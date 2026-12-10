import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestors, writeFileContained } from './fs-safe.mjs';
import { harnessGlobalHome } from './paths.mjs';
import { EXIT } from './style.mjs';

const KEYCHAIN_REF_RE = /^keychain:([a-zA-Z0-9._-]{1,64})(?:\/([a-zA-Z0-9._:@-]{1,128}))?$/;
const ENV_REF_RE = /^env:([A-Za-z_][A-Za-z0-9_]{0,127})$/;
const OP_REF_RE = /^op:\/\/([A-Za-z0-9._ -]{1,64})\/([A-Za-z0-9._ -]{1,128})\/([A-Za-z0-9._ -]{1,128})$/;

const SCRUB_MASK = '«redacted:credential»';
const DEFAULT_KEYCHAIN_SERVICE = 'ae-api';
const SECURITY_BIN = '/usr/bin/security';

function storeError(code, message, hint, exit = EXIT.error) {
  return Object.assign(new Error(message), { code, hint, exit });
}

function assertSafeKeychainPart(value, label) {
  if (!value || /[\x00-\x1f\x7f"'\\;$`<>|&]/.test(value)) {
    throw storeError('E_INVALID_INPUT', `invalid keychain ${label}`, 'use alphanumeric, dot, underscore, colon, @, or hyphen characters only');
  }
}

/**
 * Parse and strictly validate a declarative credential reference.
 * Accepted forms:
 *   - keychain:<account>
 *   - keychain:<service>/<account>
 *   - env:<ENV_VAR_NAME>
 *   - op://<vault>/<item>/<field>
 */
export function parseCredentialRef(ref) {
  if (typeof ref !== 'string') {
    throw storeError('E_INVALID_INPUT', 'credentialRef must be a non-empty string', 'use keychain:<name>, env:<VAR>, or op://<vault>/<item>/<field>');
  }
  if (/[\x00-\x1f\x7f]/.test(ref)) {
    throw storeError('E_INVALID_INPUT', 'credentialRef contains control characters or is empty', 'use keychain:<name>, env:<VAR>, or op://<vault>/<item>/<field>');
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw storeError('E_INVALID_INPUT', 'credentialRef contains control characters or is empty', 'use keychain:<name>, env:<VAR>, or op://<vault>/<item>/<field>');
  }

  let match = KEYCHAIN_REF_RE.exec(trimmed);
  if (match) {
    const hasSlash = match[2] !== undefined;
    const service = hasSlash ? match[1] : DEFAULT_KEYCHAIN_SERVICE;
    const account = hasSlash ? match[2] : match[1];
    if (service.includes('..') || account.includes('..')) {
      throw storeError('E_INVALID_INPUT', 'credentialRef cannot contain ".."', 'use a valid keychain service/account identifier');
    }
    assertSafeKeychainPart(service, 'service');
    assertSafeKeychainPart(account, 'account');
    return { backend: 'keychain', ref: trimmed, service, account };
  }

  match = ENV_REF_RE.exec(trimmed);
  if (match) {
    return { backend: 'env', ref: trimmed, varName: match[1] };
  }

  match = OP_REF_RE.exec(trimmed);
  if (match) {
    const [, vault, item, field] = match;
    if ([vault, item, field].some((part) => part.includes('..'))) {
      throw storeError('E_INVALID_INPUT', '1Password reference cannot contain ".."', 'use op://<vault>/<item>/<field>');
    }
    return { backend: 'op', ref: trimmed, vault, item, field };
  }

  throw storeError(
    'E_INVALID_INPUT',
    `unsupported credential reference: ${trimmed}`,
    'use keychain:<service>/<account>, keychain:<account>, env:<VAR_NAME>, or op://<vault>/<item>/<field>',
  );
}

/** Scrub raw and encoded secret variants from text without crashing on non-strings. */
export function scrubSecretFromText(text, secret, { username } = {}) {
  let out = String(text ?? '');
  if (!out || typeof secret !== 'string' || secret.length < 4) return out;
  const variants = new Set([
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret, 'utf8').toString('base64'),
  ]);
  if (username) {
    const basicRaw = `${username}:${secret}`;
    variants.add(basicRaw);
    variants.add(Buffer.from(basicRaw, 'utf8').toString('base64'));
  }
  for (const variant of variants) {
    if (variant.length >= 4 && out.includes(variant)) {
      out = out.split(variant).join(SCRUB_MASK);
    }
  }
  return out;
}

function isNotFoundExecError(error) {
  const status = error?.status;
  const stderr = String(error?.stderr || '');
  // macOS `/usr/bin/security` exits 44 (errSecItemNotFound); `secret-tool` exits 1 with empty/no item stderr.
  if (status === 44) return true;
  if (/could not be found|SecKeychainSearchCopyNext|no matching|not found/i.test(stderr)) return true;
  return status === 1 && !stderr.trim();
}

function isExecutableMissingError(error) {
  return error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message || ''));
}

/**
 * Create a secret-store bridge bound to an OS keychain, env map, or 1Password CLI.
 * Secrets are never accepted in CLI flags/argv or returned by `checkSecret`.
 */
export function createSecretStore({
  platform = process.platform,
  env = process.env,
  execFile = execFileSync,
  home = null,
  localAppData = env?.LOCALAPPDATA,
} = {}) {
  function dpapiFileRel(parsed) {
    const digest = createHash('sha256').update(`${parsed.service}\0${parsed.account}`).digest('hex');
    return `${digest}.dpapi`;
  }

  function dpapiRoot() {
    const base = platform === 'win32' && localAppData ? path.join(localAppData, 'ae', 'secrets') : path.join(home || harnessGlobalHome(), 'secrets');
    return path.resolve(base);
  }

  function runExec(file, args, options = {}) {
    return execFile(file, args, {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 15_000,
      ...options,
    });
  }

  function resolveKeychain(parsed) {
    if (platform === 'darwin') {
      try {
        const value = runExec(SECURITY_BIN, ['find-generic-password', '-s', parsed.service, '-a', parsed.account, '-w'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return String(value ?? '').replace(/\r?\n$/, '');
      } catch (error) {
        if (isNotFoundExecError(error)) {
          throw storeError('E_NOT_FOUND', `no keychain entry for ${parsed.ref}`, `run "ae api secret set <name>" via stdin to store it`);
        }
        throw storeError('E_SECRET_STORE', `macOS Keychain lookup failed: ${error.message}`, 'unlock the login keychain or check security(1) access');
      }
    }

    if (platform === 'linux') {
      try {
        const value = runExec('secret-tool', ['lookup', 'service', parsed.service, 'account', parsed.account], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const trimmed = String(value ?? '').replace(/\r?\n$/, '');
        if (!trimmed) throw storeError('E_NOT_FOUND', `no secret-tool entry for ${parsed.ref}`, 'run "ae api secret set <name>" via stdin');
        return trimmed;
      } catch (error) {
        if (error.code === 'E_NOT_FOUND') throw error;
        if (isExecutableMissingError(error)) {
          throw storeError('E_SECRET_STORE', 'secret-tool binary not found on PATH', 'install libsecret-tools or use env:<VAR_NAME> / op://...');
        }
        if (isNotFoundExecError(error)) {
          throw storeError('E_NOT_FOUND', `no secret-tool entry for ${parsed.ref}`, 'run "ae api secret set <name>" via stdin');
        }
        throw storeError('E_SECRET_STORE', `secret-tool lookup failed: ${error.message}`, 'ensure a Secret Service keyring is unlocked or use env:<VAR>');
      }
    }

    if (platform === 'win32') {
      const root = dpapiRoot();
      const rel = dpapiFileRel(parsed);
      const safePath = assertNoSymlinkAncestors(root, rel);
      if (!safePath || !fs.existsSync(safePath)) {
        throw storeError('E_NOT_FOUND', `no Windows DPAPI secret entry for ${parsed.ref}`, 'run "ae api secret set <name>" via stdin');
      }
      const cipherText = fs.readFileSync(safePath, 'utf8').trim();
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Security',
        '$b64 = [Console]::In.ReadToEnd().Trim()',
        '$bytes = [Convert]::FromBase64String($b64)',
        '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))',
      ].join('; ');
      try {
        const value = runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { input: cipherText });
        return String(value ?? '');
      } catch (error) {
        throw storeError('E_SECRET_STORE', `Windows DPAPI unprotect failed: ${error.message}`, 're-store the token under the current Windows user');
      }
    }

    throw storeError('E_SECRET_STORE', `unsupported keychain platform: ${platform}`, 'use env:<VAR_NAME> or op://<vault>/<item>/<field>');
  }

  function setKeychain(parsed, secretValue) {
    if (platform === 'darwin') {
      // Pass hex via `-i` stdin so the token never appears in process argv (`ps`).
      const hex = Buffer.from(secretValue, 'utf8').toString('hex');
      const commandLine = `add-generic-password -U -s "${parsed.service}" -a "${parsed.account}" -X ${hex}\n`;
      try {
        runExec(SECURITY_BIN, ['-i'], { input: commandLine });
        return { stored: true, backend: 'keychain', ref: parsed.ref };
      } catch (error) {
        throw storeError('E_SECRET_STORE', `macOS Keychain write failed: ${error.message}`, 'unlock the login keychain and retry');
      }
    }

    if (platform === 'linux') {
      try {
        runExec('secret-tool', [
          'store',
          '--label', `AE API ${parsed.service}/${parsed.account}`,
          'service', parsed.service,
          'account', parsed.account,
        ], { input: secretValue });
        return { stored: true, backend: 'keychain', ref: parsed.ref };
      } catch (error) {
        if (isExecutableMissingError(error)) {
          throw storeError('E_SECRET_STORE', 'secret-tool binary not found on PATH', 'install libsecret-tools or use env:<VAR_NAME>');
        }
        throw storeError('E_SECRET_STORE', `secret-tool store failed: ${error.message}`, 'ensure a Secret Service keyring is unlocked');
      }
    }

    if (platform === 'win32') {
      const psScript = [
        '$ErrorActionPreference = "Stop"',
        'Add-Type -AssemblyName System.Security',
        '$secret = [Console]::In.ReadToEnd()',
        '$bytes = [System.Text.Encoding]::UTF8.GetBytes($secret)',
        '$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[Console]::Out.Write([Convert]::ToBase64String($enc))',
      ].join('; ');
      try {
        const protectedB64 = String(runExec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { input: secretValue })).trim();
        const root = dpapiRoot();
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        const written = writeFileContained(root, dpapiFileRel(parsed), protectedB64 + '\n', { mode: 0o600, durable: true });
        if (!written) throw new Error('DPAPI secret path blocked by symlink or containment check');
        return { stored: true, backend: 'keychain', ref: parsed.ref };
      } catch (error) {
        throw storeError('E_SECRET_STORE', `Windows DPAPI store failed: ${error.message}`, 'verify PowerShell System.Security is available');
      }
    }

    throw storeError('E_SECRET_STORE', `unsupported keychain platform: ${platform}`, 'use env:<VAR_NAME> or op://<vault>/<item>/<field>');
  }

  function deleteKeychain(parsed) {
    if (platform === 'darwin') {
      try {
        runExec(SECURITY_BIN, ['delete-generic-password', '-s', parsed.service, '-a', parsed.account], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { deleted: true, backend: 'keychain', ref: parsed.ref };
      } catch (error) {
        if (isNotFoundExecError(error)) return { deleted: false, backend: 'keychain', ref: parsed.ref };
        throw storeError('E_SECRET_STORE', `macOS Keychain delete failed: ${error.message}`, 'check login keychain permissions');
      }
    }

    if (platform === 'linux') {
      try {
        runExec('secret-tool', ['clear', 'service', parsed.service, 'account', parsed.account], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { deleted: true, backend: 'keychain', ref: parsed.ref };
      } catch (error) {
        if (isExecutableMissingError(error)) {
          throw storeError('E_SECRET_STORE', 'secret-tool binary not found on PATH', 'install libsecret-tools');
        }
        if (isNotFoundExecError(error)) return { deleted: false, backend: 'keychain', ref: parsed.ref };
        throw storeError('E_SECRET_STORE', `secret-tool delete failed: ${error.message}`, 'check Secret Service keyring');
      }
    }

    if (platform === 'win32') {
      const root = dpapiRoot();
      const rel = dpapiFileRel(parsed);
      const safePath = assertNoSymlinkAncestors(root, rel);
      if (!safePath || !fs.existsSync(safePath)) return { deleted: false, backend: 'keychain', ref: parsed.ref };
      fs.rmSync(safePath, { force: true });
      return { deleted: true, backend: 'keychain', ref: parsed.ref };
    }

    throw storeError('E_SECRET_STORE', `unsupported keychain platform: ${platform}`, 'check OS support');
  }

  function resolveSecret(ref) {
    const parsed = parseCredentialRef(ref);
    if (parsed.backend === 'env') {
      const value = env?.[parsed.varName];
      if (typeof value !== 'string' || !value.length) {
        throw storeError('E_NOT_FOUND', `environment variable ${parsed.varName} is unset or empty`, `export ${parsed.varName} before running ae api`);
      }
      return value;
    }
    if (parsed.backend === 'op') {
      try {
        const value = runExec('op', ['read', parsed.ref], { stdio: ['ignore', 'pipe', 'pipe'] });
        const trimmed = String(value ?? '').replace(/\r?\n$/, '');
        if (!trimmed) throw storeError('E_NOT_FOUND', `1Password item returned empty value for ${parsed.ref}`, 'verify item field or sign into 1Password CLI');
        return trimmed;
      } catch (error) {
        if (error.code === 'E_NOT_FOUND') throw error;
        if (isExecutableMissingError(error)) {
          throw storeError('E_SECRET_STORE', '1Password CLI (op) not found on PATH', 'install op CLI or switch to keychain:<name> / env:<VAR>');
        }
        throw storeError('E_SECRET_STORE', `1Password lookup failed: ${error.message}`, 'run "op signin" and retry');
      }
    }
    return resolveKeychain(parsed);
  }

  function setSecret(ref, secretValue) {
    const parsed = parseCredentialRef(ref);
    if (typeof secretValue !== 'string' || !secretValue.length) {
      throw storeError('E_INVALID_INPUT', 'secret value cannot be empty', 'pipe the token to stdin');
    }
    if (parsed.backend === 'env') {
      throw storeError('E_USAGE', `${parsed.ref} is backed by an environment variable`, `set ${parsed.varName} in your shell or switch to keychain:<name>`, EXIT.usage);
    }
    if (parsed.backend === 'op') {
      throw storeError('E_USAGE', `${parsed.ref} is managed externally by 1Password`, 'update the secret in 1Password directly', EXIT.usage);
    }
    return setKeychain(parsed, secretValue);
  }

  function deleteSecret(ref) {
    const parsed = parseCredentialRef(ref);
    if (parsed.backend === 'env') {
      throw storeError('E_USAGE', `${parsed.ref} is backed by an environment variable`, `unset ${parsed.varName} in your shell`, EXIT.usage);
    }
    if (parsed.backend === 'op') {
      throw storeError('E_USAGE', `${parsed.ref} is managed externally by 1Password`, 'remove or rotate the secret in 1Password directly', EXIT.usage);
    }
    return deleteKeychain(parsed);
  }

  function checkSecret(ref) {
    const parsed = parseCredentialRef(ref);
    try {
      const value = resolveSecret(parsed.ref);
      return {
        ok: true,
        available: typeof value === 'string' && value.length > 0,
        backend: parsed.backend,
        ref: parsed.ref,
        length: typeof value === 'string' ? value.length : 0,
      };
    } catch (error) {
      if (error.code === 'E_NOT_FOUND') {
        return { ok: true, available: false, backend: parsed.backend, ref: parsed.ref, length: 0 };
      }
      return {
        ok: false,
        available: false,
        backend: parsed.backend,
        ref: parsed.ref,
        length: 0,
        code: error.code || 'E_SECRET_STORE',
        reason: error.message,
      };
    }
  }

  return { resolveSecret, setSecret, deleteSecret, checkSecret, scrubSecretFromText };
}

const defaultStore = createSecretStore();
export const resolveSecret = (ref) => defaultStore.resolveSecret(ref);
export const setSecret = (ref, value) => defaultStore.setSecret(ref, value);
export const deleteSecret = (ref) => defaultStore.deleteSecret(ref);
export const checkSecret = (ref) => defaultStore.checkSecret(ref);
