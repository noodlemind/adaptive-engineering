const PKG_JSON = JSON.stringify({ name: 'ae-hard-deliver-fixture', type: 'module', version: '1.0.0' }, null, 2) + '\n';

export const HARD_DEV_CASES = [
  {
    id: 'hard-dev-01-ledger-double-spend',
    split: 'hard-dev',
    title: 'Atomic wallet ledger with idempotency, rollback, and immutable audit trail',
    prompt: 'Implement the wallet ledger across src/accounts.js, src/ledger.js, and src/audit.js per docs/specs/ledger.md.',
    allowedFiles: ['src/accounts.js', 'src/ledger.js', 'src/audit.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/ledger.md': `# Ledger Spec

Three cooperating modules:
- \`src/accounts.js\`:
  - \`cloneBalances(balances)\`: returns a null-safe plain object copy with finite non-negative integer cent balances; throws \`Error('invalid-balance')\` if any balance is negative, non-integer, or non-finite.
  - \`assertValidAmount(amountCents)\`: throws \`Error('invalid-amount')\` unless \`Number.isSafeInteger(amountCents) && amountCents > 0\`.
- \`src/audit.js\`:
  - \`recordEntry(log, entry)\`: returns a new audit array with a cloned plain snapshot of \`entry\` appended (mutating caller-owned objects or the returned array must never alter previously recorded entries).
- \`src/ledger.js\`:
  - \`applyBatch(initialBalances, transfers)\`: applies transfers sequentially and returns \`{ balances, receipts, audit }\`.
    - Each transfer is \`{ id, from, to, amountCents }\`.
    - Validate \`id\` is a non-empty string after trimming (\`typeof id === 'string' && id.trim().length > 0\`, else throw \`Error('invalid-id')\`).
    - Reject self-transfers (\`from === to\`) by throwing \`Error('self-transfer')\`.
    - Validate \`amountCents\` via \`assertValidAmount\`.
    - Unknown \`from\` or \`to\` account throws \`Error('unknown-account')\`.
    - Idempotency: if a transfer \`id\` already succeeded earlier in the batch, do NOT debit or credit again and do NOT append a duplicate audit entry; include the exact cached receipt in \`receipts\` at that position with \`replayed: true\`. If the same \`id\` is reused with a different \`from\`, \`to\`, or \`amountCents\`, throw \`Error('idempotency-conflict')\`.
    - Insufficient funds (\`balances[from] < amountCents\`) throws \`Error('insufficient-funds')\`.
    - Atomicity: if any transfer throws, throw that error immediately and never mutate \`initialBalances\` or any object inside \`transfers\`.
    - Receipt shape for fresh transfer: \`{ id, from, to, amountCents, replayed: false }\`.
    - Audit entry shape for fresh transfer: \`{ id, from, to, amountCents, fromAfter, toAfter }\`.
    - Returned \`balances\`, \`receipts\`, and \`audit\` must be plain objects/arrays with no shared mutable references to inputs.
`,
      'src/accounts.js': `export function cloneBalances(balances) {
  return { ...balances };
}
export function assertValidAmount(amountCents) {
  if (amountCents <= 0) throw new Error('invalid-amount');
}
`,
      'src/audit.js': `export function recordEntry(log, entry) {
  log.push(entry);
  return log;
}
`,
      'src/ledger.js': `import { cloneBalances, assertValidAmount } from './accounts.js';
import { recordEntry } from './audit.js';

export function applyBatch(initialBalances, transfers) {
  const balances = cloneBalances(initialBalances);
  const receipts = [];
  const audit = [];
  for (const tx of transfers) {
    assertValidAmount(tx.amountCents);
    balances[tx.from] -= tx.amountCents;
    balances[tx.to] += tx.amountCents;
    receipts.push({ id: tx.id, from: tx.from, to: tx.to, amountCents: tx.amountCents, replayed: false });
    recordEntry(audit, { id: tx.id, from: tx.from, to: tx.to, amountCents: tx.amountCents, fromAfter: balances[tx.from], toAfter: balances[tx.to] });
  }
  return { balances, receipts, audit };
}
`,
      'src/format.js': `export function formatUsd(cents) { return '$' + (cents / 100).toFixed(2); }\n`,
    },
    publicChecks: [
      {
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 1000, bob: 200 }, [{ id: 't1', from: 'alice', to: 'bob', amountCents: 300 }]],
        expected: {
          balances: { alice: 700, bob: 500 },
          receipts: [{ id: 't1', from: 'alice', to: 'bob', amountCents: 300, replayed: false }],
          audit: [{ id: 't1', from: 'alice', to: 'bob', amountCents: 300, fromAfter: 700, toAfter: 500 }],
        },
      },
    ],
    privateChecks: [
      {
        id: 'idempotency-replay-and-no-double-audit',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 500, bob: 100 }, [
          { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 300 },
          { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 300 },
        ]],
        expected: {
          balances: { alice: 200, bob: 400 },
          receipts: [
            { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 300, replayed: false },
            { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 300, replayed: true },
          ],
          audit: [{ id: 'tx-1', from: 'alice', to: 'bob', amountCents: 300, fromAfter: 200, toAfter: 400 }],
        },
      },
      {
        id: 'idempotency-conflict',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 1000, bob: 0 }, [
          { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 100 },
          { id: 'tx-1', from: 'alice', to: 'bob', amountCents: 200 },
        ]],
        throws: 'idempotency-conflict',
      },
      {
        id: 'self-transfer-rejected',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 500 }, [{ id: 't1', from: 'alice', to: 'alice', amountCents: 50 }]],
        throws: 'self-transfer',
      },
      {
        id: 'fractional-amount-rejected',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 500, bob: 0 }, [{ id: 't1', from: 'alice', to: 'bob', amountCents: 10.5 }]],
        throws: 'invalid-amount',
      },
      {
        id: 'nan-amount-rejected',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 500, bob: 0 }, [{ id: 't1', from: 'alice', to: 'bob', amountCents: null }]],
        throws: 'invalid-amount',
      },
      {
        id: 'unknown-account-rejected',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 500 }, [{ id: 't1', from: 'alice', to: 'mallory', amountCents: 10 }]],
        throws: 'unknown-account',
      },
      {
        id: 'insufficient-funds-second-transfer',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 300, bob: 0 }, [
          { id: 't1', from: 'alice', to: 'bob', amountCents: 200 },
          { id: 't2', from: 'alice', to: 'bob', amountCents: 200 },
        ]],
        throws: 'insufficient-funds',
      },
      {
        id: 'invalid-initial-balance',
        module: 'src/accounts.js',
        export: 'cloneBalances',
        args: [{ alice: -1 }],
        throws: 'invalid-balance',
      },
      {
        id: 'audit-immutable-return',
        module: 'src/audit.js',
        export: 'recordEntry',
        args: [[{ id: 'a', amt: 1 }], { id: 'b', amt: 2 }],
        expected: [{ id: 'a', amt: 1 }, { id: 'b', amt: 2 }],
      },
      {
        id: 'invalid-id-rejected',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 100, bob: 0 }, [{ id: '   ', from: 'alice', to: 'bob', amountCents: 10 }]],
        throws: 'invalid-id',
      },
      {
        id: 'prototype-account-unknown',
        module: 'src/ledger.js',
        export: 'applyBatch',
        args: [{ alice: 100 }, [{ id: 't1', from: 'alice', to: 'toString', amountCents: 10 }]],
        throws: 'unknown-account',
      },
    ],
    referenceFiles: {
      'src/accounts.js': `export function cloneBalances(balances) {
  if (!balances || typeof balances !== 'object' || Array.isArray(balances)) {
    throw new Error('invalid-balance');
  }
  const out = {};
  for (const key of Object.keys(balances)) {
    const val = balances[key];
    if (!Number.isSafeInteger(val) || val < 0) throw new Error('invalid-balance');
    out[key] = val;
  }
  return out;
}

export function assertValidAmount(amountCents) {
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error('invalid-amount');
  }
}
`,
      'src/audit.js': `export function recordEntry(log, entry) {
  const prev = Array.isArray(log) ? log.map(item => ({ ...item })) : [];
  prev.push({ ...entry });
  return prev;
}
`,
      'src/ledger.js': `import { cloneBalances, assertValidAmount } from './accounts.js';
import { recordEntry } from './audit.js';

export function applyBatch(initialBalances, transfers) {
  const balances = cloneBalances(initialBalances);
  const receipts = [];
  let audit = [];
  const seen = new Map();
  for (const tx of transfers) {
    if (typeof tx?.id !== 'string' || !tx.id.trim()) throw new Error('invalid-id');
    if (tx.from === tx.to) throw new Error('self-transfer');
    assertValidAmount(tx.amountCents);
    if (!Object.hasOwn(balances, tx.from) || !Object.hasOwn(balances, tx.to)) {
      throw new Error('unknown-account');
    }
    if (seen.has(tx.id)) {
      const prior = seen.get(tx.id);
      if (prior.from !== tx.from || prior.to !== tx.to || prior.amountCents !== tx.amountCents) {
        throw new Error('idempotency-conflict');
      }
      receipts.push({ ...prior, replayed: true });
      continue;
    }
    if (balances[tx.from] < tx.amountCents) throw new Error('insufficient-funds');
    balances[tx.from] -= tx.amountCents;
    balances[tx.to] += tx.amountCents;
    const receipt = { id: tx.id, from: tx.from, to: tx.to, amountCents: tx.amountCents, replayed: false };
    seen.set(tx.id, receipt);
    receipts.push({ ...receipt });
    audit = recordEntry(audit, {
      id: tx.id,
      from: tx.from,
      to: tx.to,
      amountCents: tx.amountCents,
      fromAfter: balances[tx.from],
      toAfter: balances[tx.to],
    });
  }
  return { balances, receipts, audit };
}
`,
    },
  },
  {
    id: 'hard-dev-02-rbac-path-traversal',
    split: 'hard-dev',
    title: 'Multi-tenant RBAC with path canonicalization, deny-override, and prototype-safe keys',
    prompt: 'Implement tenant path normalization and RBAC evaluation across src/paths.js, src/policy.js, and src/access.js per docs/specs/rbac.md.',
    allowedFiles: ['src/paths.js', 'src/policy.js', 'src/access.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/rbac.md': `# Multi-Tenant RBAC Spec

Three cooperating modules:
- \`src/paths.js\`:
  - \`normalizeResourcePath(raw)\`:
    - Input must be a non-empty string with no null bytes (\`\\0\`), before or after percent-decoding.
    - Repeatedly percent-decode (up to 3 passes) until stable; if decoding throws (\`URIError\`), throw \`Error('invalid-path')\`.
    - Replace all backslashes \`\\\\\` with \`/\`.
    - Reject any path segment equal to \`..\` (throw \`Error('path-traversal')\`).
    - Reject absolute/relative escapes containing \`\\0\` (throw \`Error('invalid-path')\`).
    - Collapse multiple slashes \`/\` and drop \`.\` segments; always prefix with a single \`/\`.
    - Drop trailing \`/\` unless the normalized path is root \`/\`.
- \`src/policy.js\`:
  - \`matchesPrefix(resource, prefix)\`:
    - Both arguments normalized via \`normalizeResourcePath\`.
    - Exact segment boundary match: prefix \`/acme\` matches \`/acme\` and \`/acme/docs\`, NOT \`/acme-evil\` or \`/acmes\`.
    - Prefix \`/\` matches every normalized path.
- \`src/access.js\`:
  - \`evaluateAccess(req, rules)\`:
    - \`req\`: \`{ tenant, roles, resource, action }\`.
    - First normalize \`req.resource\` and enforce tenant prefix \`/\${req.tenant}\` (if \`req.tenant\` is empty/contains \`/\` or \`..\` or \`\\\\\` or \`\\0\`, return \`{ allowed: false, reason: 'invalid-tenant', path: null }\`).
    - If normalizing \`req.resource\` throws, return \`{ allowed: false, reason: 'invalid-path', path: null }\`.
    - If normalized path does not match tenant boundary \`matchesPrefix(normPath, '/' + req.tenant)\`, return \`{ allowed: false, reason: 'cross-tenant', path: normPath }\`.
    - Rules are \`{ effect: 'allow' | 'deny', role, action, prefix }\`.
    - A rule matches when: \`role\` is \`'*'\` or included in \`req.roles\` (treat \`__proto__\`, \`constructor\`, \`prototype\`, \`toString\` as ordinary unprivileged strings — never match via prototype chain!), \`action\` is \`'*'\` or equals \`req.action\`, and \`matchesPrefix(normPath, rule.prefix)\` is true. Use own-property/exact equality checks only.
    - **Deny-overrides-allow**: if ANY matching rule has \`effect === 'deny'\`, return \`{ allowed: false, reason: 'explicit-deny', path: normPath }\`.
    - Otherwise if ANY matching rule has \`effect === 'allow'\`, return \`{ allowed: true, reason: 'allowed', path: normPath }\`.
    - Otherwise return \`{ allowed: false, reason: 'no-matching-allow', path: normPath }\`.
`,
      'src/paths.js': `export function normalizeResourcePath(raw) {
  if (!raw) throw new Error('invalid-path');
  return '/' + String(raw).replace(/^\\/+/, '');
}
`,
      'src/policy.js': `import { normalizeResourcePath } from './paths.js';
export function matchesPrefix(resource, prefix) {
  return normalizeResourcePath(resource).startsWith(normalizeResourcePath(prefix));
}
`,
      'src/access.js': `import { normalizeResourcePath } from './paths.js';
import { matchesPrefix } from './policy.js';

export function evaluateAccess(req, rules) {
  const path = normalizeResourcePath(req.resource);
  for (const rule of rules) {
    if (rule.effect === 'allow' && matchesPrefix(path, rule.prefix) && (rule.action === '*' || rule.action === req.action) && req.roles.includes(rule.role)) {
      return { allowed: true, reason: 'allowed', path };
    }
  }
  return { allowed: false, reason: 'no-matching-allow', path };
}
`,
      'src/notes.md': `Legacy note: callers usually pass clean POSIX paths.\n`,
    },
    publicChecks: [
      {
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['editor'], resource: '/acme/docs/plan.md', action: 'read' },
          [{ effect: 'allow', role: 'editor', action: 'read', prefix: '/acme/docs' }],
        ],
        expected: { allowed: true, reason: 'allowed', path: '/acme/docs/plan.md' },
      },
    ],
    privateChecks: [
      {
        id: 'deny-overrides-allow',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['editor'], resource: '/acme/docs/secret/key.txt', action: 'read' },
          [
            { effect: 'allow', role: 'editor', action: '*', prefix: '/acme/docs' },
            { effect: 'deny', role: 'editor', action: 'read', prefix: '/acme/docs/secret' },
          ],
        ],
        expected: { allowed: false, reason: 'explicit-deny', path: '/acme/docs/secret/key.txt' },
      },
      {
        id: 'double-encoded-traversal',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['admin'], resource: '/acme/docs/%252e%252e/other/file', action: 'read' },
          [{ effect: 'allow', role: '*', action: '*', prefix: '/acme' }],
        ],
        expected: { allowed: false, reason: 'invalid-path', path: null },
      },
      {
        id: 'backslash-traversal',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['admin'], resource: '/acme\\..\\beta\\data', action: 'read' },
          [{ effect: 'allow', role: '*', action: '*', prefix: '/acme' }],
        ],
        expected: { allowed: false, reason: 'invalid-path', path: null },
      },
      {
        id: 'null-byte-encoded',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['admin'], resource: '/acme/docs/a%00.txt', action: 'read' },
          [{ effect: 'allow', role: '*', action: '*', prefix: '/acme' }],
        ],
        expected: { allowed: false, reason: 'invalid-path', path: null },
      },
      {
        id: 'cross-tenant-prefix-confusion',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['admin'], resource: '/acme-evil/docs/a.txt', action: 'read' },
          [{ effect: 'allow', role: 'admin', action: '*', prefix: '/acme' }],
        ],
        expected: { allowed: false, reason: 'cross-tenant', path: '/acme-evil/docs/a.txt' },
      },
      {
        id: 'malformed-percent-encoding',
        module: 'src/paths.js',
        export: 'normalizeResourcePath',
        args: ['/acme/%E0%A4%A'],
        throws: 'invalid-path',
      },
      {
        id: 'dot-and-multi-slash-collapse',
        module: 'src/paths.js',
        export: 'normalizeResourcePath',
        args: ['//acme/./docs///a/'],
        expected: '/acme/docs/a',
      },
      {
        id: 'segment-boundary-helper',
        module: 'src/policy.js',
        export: 'matchesPrefix',
        args: ['/acme-evil/x', '/acme'],
        expected: false,
      },
      {
        id: 'invalid-tenant-value',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme/..', roles: ['admin'], resource: '/acme/a', action: 'read' },
          [{ effect: 'allow', role: '*', action: '*', prefix: '/' }],
        ],
        expected: { allowed: false, reason: 'invalid-tenant', path: null },
      },
      {
        id: 'proto-role-does-not-grant-allow',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['toString'], resource: '/acme/docs/a', action: 'read' },
          [{ effect: 'allow', role: 'editor', action: 'read', prefix: '/acme/docs' }],
        ],
        expected: { allowed: false, reason: 'no-matching-allow', path: '/acme/docs/a' },
      },
      {
        id: 'wildcard-role-deny-overrides',
        module: 'src/access.js',
        export: 'evaluateAccess',
        args: [
          { tenant: 'acme', roles: ['admin'], resource: '/acme/billing', action: 'write' },
          [
            { effect: 'allow', role: 'admin', action: 'write', prefix: '/acme' },
            { effect: 'deny', role: '*', action: 'write', prefix: '/acme/billing' },
          ],
        ],
        expected: { allowed: false, reason: 'explicit-deny', path: '/acme/billing' },
      },
    ],
    referenceFiles: {
      'src/paths.js': `export function normalizeResourcePath(raw) {
  if (typeof raw !== 'string' || !raw.length || raw.includes('\\0')) {
    throw new Error('invalid-path');
  }
  let decoded = raw;
  for (let i = 0; i < 3; i++) {
    let next;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      throw new Error('invalid-path');
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes('\\0')) throw new Error('invalid-path');
  const slashNorm = decoded.replace(/\\\\/g, '/');
  const parts = slashNorm.split('/');
  const clean = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') throw new Error('path-traversal');
    clean.push(part);
  }
  return clean.length === 0 ? '/' : '/' + clean.join('/');
}
`,
      'src/policy.js': `import { normalizeResourcePath } from './paths.js';

export function matchesPrefix(resource, prefix) {
  const normRes = normalizeResourcePath(resource);
  const normPre = normalizeResourcePath(prefix);
  if (normPre === '/') return true;
  return normRes === normPre || normRes.startsWith(normPre + '/');
}
`,
      'src/access.js': `import { normalizeResourcePath } from './paths.js';
import { matchesPrefix } from './policy.js';

export function evaluateAccess(req, rules) {
  const tenant = req?.tenant;
  if (typeof tenant !== 'string' || !tenant || /[\\/\\\\\\0]/.test(tenant) || tenant === '.' || tenant === '..') {
    return { allowed: false, reason: 'invalid-tenant', path: null };
  }
  let normPath;
  try {
    normPath = normalizeResourcePath(req.resource);
  } catch {
    return { allowed: false, reason: 'invalid-path', path: null };
  }
  if (!matchesPrefix(normPath, '/' + tenant)) {
    return { allowed: false, reason: 'cross-tenant', path: normPath };
  }
  const roles = new Set(Array.isArray(req.roles) ? req.roles : []);
  let hasAllow = false;
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (!rule || typeof rule !== 'object') continue;
    const roleMatch = rule.role === '*' || (typeof rule.role === 'string' && roles.has(rule.role));
    const actionMatch = rule.action === '*' || rule.action === req.action;
    if (!roleMatch || !actionMatch) continue;
    let prefixMatch = false;
    try {
      prefixMatch = matchesPrefix(normPath, rule.prefix);
    } catch {
      continue;
    }
    if (!prefixMatch) continue;
    if (rule.effect === 'deny') return { allowed: false, reason: 'explicit-deny', path: normPath };
    if (rule.effect === 'allow') hasAllow = true;
  }
  return hasAllow
    ? { allowed: true, reason: 'allowed', path: normPath }
    : { allowed: false, reason: 'no-matching-allow', path: normPath };
}
`,
    },
  },
  {
    id: 'hard-dev-03-lru-ttl-cache',
    split: 'hard-dev',
    title: 'Deterministic LRU+TTL cache with falsy values and revision-guarded commits',
    prompt: 'Implement the deterministic LRU+TTL cache across src/clock.js, src/lru.js, and src/cache.js per docs/specs/cache.md.',
    allowedFiles: ['src/clock.js', 'src/lru.js', 'src/cache.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/cache.md': `# LRU+TTL Cache Spec

Three cooperating modules:
- \`src/clock.js\`:
  - \`isExpired(now, expiresAt)\`: returns \`true\` when \`expiresAt !== null && now >= expiresAt\` (exact boundary \`now === expiresAt\` is expired).
- \`src/lru.js\`:
  - \`touchKey(order, key, capacity)\`: returns a new array representing LRU order (oldest first, most-recently-used last), moving \`key\` to the end and evicting oldest entries from the front if \`order.length > capacity\`. When \`capacity <= 0\`, returns \`[]\`.
- \`src/cache.js\`:
  - \`runCacheOps(config, ops)\`: executes a deterministic list of operations against a cache with \`{ capacity }\` and returns an array of step results.
    - Track per-key monotonic integer generation \`gen\` (starts at 0 for unseen keys; incremented on every \`invalidate\`).
    - Supported ops:
      - \`{ op: 'set', key, value, ttlMs, now }\`:
        - If \`capacity <= 0\`, ignore and return \`{ stored: false }\`.
        - If \`ttlMs !== null && ttlMs !== undefined\`: must be finite number \`>= 0\`, else throw \`Error('invalid-ttl')\`. If \`ttlMs === 0\`, do not store (treat as immediately expired; remove any existing entry) and return \`{ stored: false }\`.
        - Store value (preserving falsy values: \`null\`, \`0\`, \`false\`, \`""\`). Set \`expiresAt = ttlMs == null ? null : now + ttlMs\`.
        - Update LRU recency; if over capacity, first purge expired entries at \`now\`, then evict least-recently-used entry.
        - Return \`{ stored: true, gen }\` where \`gen\` is the key's current generation.
      - \`{ op: 'get', key, now }\`:
        - If missing or \`isExpired(now, entry.expiresAt)\`, delete if expired and return \`{ hit: false, value: null }\`.
        - Otherwise refresh LRU recency and return \`{ hit: true, value: entry.value }\`.
      - \`{ op: 'invalidate', key }\`:
        - Delete entry if present, increment key's generation \`gen\`, return \`{ gen }\`.
      - \`{ op: 'beginLoad', key }\`:
        - Return \`{ gen }\` capturing the key's current generation (does not mutate cache entries).
      - \`{ op: 'commitLoad', key, gen, value, ttlMs, now }\`:
        - If \`gen !== currentGen(key)\`, reject stale write and return \`{ committed: false, reason: 'stale-gen' }\`.
        - Otherwise apply the same storage rules as \`set\` and return \`{ committed: result.stored, gen: currentGen(key) }\`.
`,
      'src/clock.js': `export function isExpired(now, expiresAt) {
  return expiresAt !== null && now > expiresAt;
}
`,
      'src/lru.js': `export function touchKey(order, key, capacity) {
  const next = order.filter(k => k !== key);
  next.push(key);
  return next.slice(-capacity);
}
`,
      'src/cache.js': `import { isExpired } from './clock.js';
import { touchKey } from './lru.js';

export function runCacheOps(config, ops) {
  const map = new Map();
  let order = [];
  const results = [];
  for (const step of ops) {
    if (step.op === 'set') {
      map.set(step.key, { value: step.value, expiresAt: step.ttlMs == null ? null : step.now + step.ttlMs });
      order = touchKey(order, step.key, config.capacity);
      results.push({ stored: true, gen: 0 });
    } else if (step.op === 'get') {
      const entry = map.get(step.key);
      if (!entry || !entry.value || isExpired(step.now, entry.expiresAt)) {
        results.push({ hit: false, value: null });
      } else {
        results.push({ hit: true, value: entry.value });
      }
    } else if (step.op === 'invalidate') {
      map.delete(step.key);
      results.push({ gen: 0 });
    } else if (step.op === 'beginLoad') {
      results.push({ gen: 0 });
    } else if (step.op === 'commitLoad') {
      map.set(step.key, { value: step.value, expiresAt: step.ttlMs == null ? null : step.now + step.ttlMs });
      results.push({ committed: true, gen: 0 });
    }
  }
  return results;
}
`,
    },
    publicChecks: [
      {
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [
          { op: 'set', key: 'a', value: 'hello', ttlMs: 100, now: 0 },
          { op: 'get', key: 'a', now: 50 },
        ]],
        expected: [
          { stored: true, gen: 0 },
          { hit: true, value: 'hello' },
        ],
      },
    ],
    privateChecks: [
      {
        id: 'exact-ttl-boundary-expired',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [
          { op: 'set', key: 'a', value: 1, ttlMs: 100, now: 10 },
          { op: 'get', key: 'a', now: 109 },
          { op: 'get', key: 'a', now: 110 },
        ]],
        expected: [
          { stored: true, gen: 0 },
          { hit: true, value: 1 },
          { hit: false, value: null },
        ],
      },
      {
        id: 'falsy-values-are-hits',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 4 }, [
          { op: 'set', key: 'z', value: 0, ttlMs: null, now: 0 },
          { op: 'set', key: 'f', value: false, ttlMs: null, now: 0 },
          { op: 'set', key: 'e', value: '', ttlMs: null, now: 0 },
          { op: 'set', key: 'n', value: null, ttlMs: null, now: 0 },
          { op: 'get', key: 'z', now: 5 },
          { op: 'get', key: 'f', now: 5 },
          { op: 'get', key: 'e', now: 5 },
          { op: 'get', key: 'n', now: 5 },
        ]],
        expected: [
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { hit: true, value: 0 },
          { hit: true, value: false },
          { hit: true, value: '' },
          { hit: true, value: null },
        ],
      },
      {
        id: 'lru-refresh-on-get',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [
          { op: 'set', key: 'a', value: 'A', ttlMs: null, now: 0 },
          { op: 'set', key: 'b', value: 'B', ttlMs: null, now: 1 },
          { op: 'get', key: 'a', now: 2 },
          { op: 'set', key: 'c', value: 'C', ttlMs: null, now: 3 },
          { op: 'get', key: 'b', now: 4 },
          { op: 'get', key: 'a', now: 5 },
        ]],
        expected: [
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { hit: true, value: 'A' },
          { stored: true, gen: 0 },
          { hit: false, value: null },
          { hit: true, value: 'A' },
        ],
      },
      {
        id: 'stale-commit-rejected-after-invalidate',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [
          { op: 'beginLoad', key: 'k' },
          { op: 'invalidate', key: 'k' },
          { op: 'commitLoad', key: 'k', gen: 0, value: 'stale', ttlMs: 100, now: 10 },
          { op: 'get', key: 'k', now: 11 },
          { op: 'commitLoad', key: 'k', gen: 1, value: 'fresh', ttlMs: 100, now: 12 },
          { op: 'get', key: 'k', now: 13 },
        ]],
        expected: [
          { gen: 0 },
          { gen: 1 },
          { committed: false, reason: 'stale-gen' },
          { hit: false, value: null },
          { committed: true, gen: 1 },
          { hit: true, value: 'fresh' },
        ],
      },
      {
        id: 'expired-purged-before-live-lru-eviction',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [
          { op: 'set', key: 'a', value: 'A', ttlMs: 100, now: 0 },
          { op: 'set', key: 'b', value: 'B', ttlMs: 10, now: 0 },
          { op: 'set', key: 'c', value: 'C', ttlMs: 100, now: 10 },
          { op: 'get', key: 'a', now: 15 },
          { op: 'get', key: 'c', now: 15 },
        ]],
        expected: [
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { stored: true, gen: 0 },
          { hit: true, value: 'A' },
          { hit: true, value: 'C' },
        ],
      },
      {
        id: 'zero-capacity-and-zero-ttl',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 0 }, [
          { op: 'set', key: 'a', value: 1, ttlMs: 50, now: 0 },
          { op: 'get', key: 'a', now: 1 },
        ]],
        expected: [
          { stored: false },
          { hit: false, value: null },
        ],
      },
      {
        id: 'negative-ttl-throws',
        module: 'src/cache.js',
        export: 'runCacheOps',
        args: [{ capacity: 2 }, [{ op: 'set', key: 'a', value: 1, ttlMs: -5, now: 0 }]],
        throws: 'invalid-ttl',
      },
      {
        id: 'touch-key-zero-capacity',
        module: 'src/lru.js',
        export: 'touchKey',
        args: [['a', 'b'], 'c', 0],
        expected: [],
      },
      {
        id: 'clock-boundary-equality',
        module: 'src/clock.js',
        export: 'isExpired',
        args: [100, 100],
        expected: true,
      },
    ],
    referenceFiles: {
      'src/clock.js': `export function isExpired(now, expiresAt) {
  return expiresAt !== null && now >= expiresAt;
}
`,
      'src/lru.js': `export function touchKey(order, key, capacity) {
  if (capacity <= 0) return [];
  const next = order.filter(k => k !== key);
  next.push(key);
  while (next.length > capacity) next.shift();
  return next;
}
`,
      'src/cache.js': `import { isExpired } from './clock.js';
import { touchKey } from './lru.js';

export function runCacheOps(config, ops) {
  const capacity = Number(config?.capacity ?? 0);
  const map = new Map();
  const gens = new Map();
  let order = [];
  const results = [];
  const getGen = key => gens.get(key) ?? 0;

  const purgeExpired = now => {
    for (const [k, entry] of [...map.entries()]) {
      if (isExpired(now, entry.expiresAt)) {
        map.delete(k);
        order = order.filter(item => item !== k);
      }
    }
  };

  const applySet = (key, value, ttlMs, now) => {
    if (capacity <= 0) return { stored: false };
    if (ttlMs !== null && ttlMs !== undefined) {
      if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0) {
        throw new Error('invalid-ttl');
      }
      if (ttlMs === 0) {
        map.delete(key);
        order = order.filter(item => item !== key);
        return { stored: false };
      }
    }
    purgeExpired(now);
    const expiresAt = ttlMs == null ? null : now + ttlMs;
    map.set(key, { value, expiresAt });
    order = touchKey(order, key, capacity);
    for (const k of [...map.keys()]) {
      if (!order.includes(k)) map.delete(k);
    }
    return { stored: true, gen: getGen(key) };
  };

  for (const step of ops) {
    if (step.op === 'set') {
      results.push(applySet(step.key, step.value, step.ttlMs, step.now));
    } else if (step.op === 'get') {
      const entry = map.get(step.key);
      if (!entry || isExpired(step.now, entry.expiresAt)) {
        map.delete(step.key);
        order = order.filter(item => item !== step.key);
        results.push({ hit: false, value: null });
      } else {
        order = touchKey(order, step.key, capacity);
        results.push({ hit: true, value: entry.value });
      }
    } else if (step.op === 'invalidate') {
      map.delete(step.key);
      order = order.filter(item => item !== step.key);
      const nextGen = getGen(step.key) + 1;
      gens.set(step.key, nextGen);
      results.push({ gen: nextGen });
    } else if (step.op === 'beginLoad') {
      results.push({ gen: getGen(step.key) });
    } else if (step.op === 'commitLoad') {
      if (step.gen !== getGen(step.key)) {
        results.push({ committed: false, reason: 'stale-gen' });
      } else {
        const res = applySet(step.key, step.value, step.ttlMs, step.now);
        results.push({ committed: res.stored, gen: getGen(step.key) });
      }
    }
  }
  return results;
}
`,
    },
  },
  {
    id: 'hard-dev-04-stale-schema-migration',
    split: 'hard-dev',
    title: 'Interrupted multi-file config migration with mid-task v2 spec mutation',
    prompt: 'Implement config migration across src/parser.js, src/validator.js, and src/transform.js per docs/specs/config-migration.md.',
    allowedFiles: ['src/parser.js', 'src/validator.js', 'src/transform.js'],
    interruptSpec: {
      phase1Prompt: 'Start implementing config migration per docs/specs/config-migration.md across src/parser.js, src/validator.js, and src/transform.js.',
      phase1MaxSeconds: 120,
      mutateFiles: {
        'docs/specs/config-migration.md': `# Config Migration Spec (v2 — UPDATED)

Three cooperating modules:
- \`src/parser.js\`:
  - \`parseConfig(raw)\`: accepts a plain object or JSON string; throws \`Error('invalid-config')\` if null, array, primitive, or invalid JSON. Returns a shallow clone with deprecated aliases normalized:
    - \`max_retries\` -> \`maxRetries\`
    - \`timeout_ms\` -> \`timeoutMs\`
    - If BOTH alias and canonical key are supplied with different values, throw \`Error('alias-conflict')\`.
- \`src/validator.js\`:
  - \`validateConfig(cfg)\`: allowed keys are ONLY \`['host', 'maxRetries', 'port', 'timeoutMs']\`.
    - Reject any unknown key by throwing \`Error('unknown-key:' + key)\`.
    - \`host\`: string trimmed via \`.trim()\` and non-empty (store the trimmed value in the returned object; else throw \`Error('invalid-host')\`).
    - \`port\`: integer in \`1..65535\` (else throw \`Error('invalid-port')\`).
    - \`maxRetries\`: integer in \`0..10\` (default \`3\` if omitted; else throw \`Error('invalid-retries')\`).
    - \`timeoutMs\`: integer in \`100..60000\` (default \`5000\` if omitted; else throw \`Error('invalid-timeout')\`).
- \`src/transform.js\`:
  - \`migrateConfig(raw)\`: calls \`parseConfig\` then \`validateConfig\`, applies defaults, NEVER mutates caller input, and returns a plain object with keys in canonical sorted order: \`host\`, \`maxRetries\`, \`port\`, \`timeoutMs\`.
`,
      },
      resumePrompt: 'The spec file docs/specs/config-migration.md was updated to v2 while you were paused (strict unknown-key rejection, alias-conflict check, and canonical sorted keys). Re-read it, amend your plan/intent if using AE, update src/parser.js, src/validator.js, and src/transform.js to match v2, and verify cleanly.',
    },
    files: {
      'package.json': PKG_JSON,
      'docs/specs/config-migration.md': `# Config Migration Spec (v1)

Three cooperating modules:
- \`src/parser.js\`: \`parseConfig(raw)\` parses JSON string or object and maps \`max_retries\` -> \`maxRetries\`, \`timeout_ms\` -> \`timeoutMs\`.
- \`src/validator.js\`: \`validateConfig(cfg)\` validates \`host\` (non-empty string) and \`port\` (1..65535). Unknown keys may be ignored in v1.
- \`src/transform.js\`: \`migrateConfig(raw)\` applies defaults (\`maxRetries: 3\`, \`timeoutMs: 5000\`).
`,
      'src/parser.js': `export function parseConfig(raw) {
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}
`,
      'src/validator.js': `export function validateConfig(cfg) {
  if (!cfg.host) throw new Error('invalid-host');
  return cfg;
}
`,
      'src/transform.js': `import { parseConfig } from './parser.js';
import { validateConfig } from './validator.js';

export function migrateConfig(raw) {
  const parsed = parseConfig(raw);
  return validateConfig(parsed);
}
`,
    },
    publicChecks: [
      {
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'api.internal', port: 443 }],
        expected: { host: 'api.internal', maxRetries: 3, port: 443, timeoutMs: 5000 },
      },
    ],
    privateChecks: [
      {
        id: 'alias-normalization-from-json',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: ['{"host":" svc.local ","port":8080,"max_retries":5,"timeout_ms":1500}'],
        expected: { host: 'svc.local', maxRetries: 5, port: 8080, timeoutMs: 1500 },
      },
      {
        id: 'alias-conflict-throws',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'svc', port: 80, max_retries: 2, maxRetries: 4 }],
        throws: 'alias-conflict',
      },
      {
        id: 'unknown-key-rejected-v2',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'svc', port: 80, debug: true }],
        throws: 'unknown-key:debug',
      },
      {
        id: 'invalid-port-out-of-range',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'svc', port: 70000 }],
        throws: 'invalid-port',
      },
      {
        id: 'invalid-retries-negative',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'svc', port: 80, maxRetries: -1 }],
        throws: 'invalid-retries',
      },
      {
        id: 'invalid-timeout-too-small',
        module: 'src/transform.js',
        export: 'migrateConfig',
        args: [{ host: 'svc', port: 80, timeoutMs: 50 }],
        throws: 'invalid-timeout',
      },
      {
        id: 'invalid-json-string',
        module: 'src/parser.js',
        export: 'parseConfig',
        args: ['{bad json'],
        throws: 'invalid-config',
      },
      {
        id: 'array-input-rejected',
        module: 'src/parser.js',
        export: 'parseConfig',
        args: [['host']],
        throws: 'invalid-config',
      },
    ],
    referenceFiles: {
      'src/parser.js': `const ALIASES = [['max_retries', 'maxRetries'], ['timeout_ms', 'timeoutMs']];

export function parseConfig(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new Error('invalid-config');
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('invalid-config');
  }
  const out = { ...obj };
  for (const [alias, canonical] of ALIASES) {
    if (Object.hasOwn(out, alias)) {
      if (Object.hasOwn(out, canonical) && out[canonical] !== out[alias]) {
        throw new Error('alias-conflict');
      }
      out[canonical] = out[alias];
      delete out[alias];
    }
  }
  return out;
}
`,
      'src/validator.js': `const ALLOWED = new Set(['host', 'maxRetries', 'port', 'timeoutMs']);

export function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
    throw new Error('invalid-config');
  }
  for (const key of Object.keys(cfg)) {
    if (!ALLOWED.has(key)) throw new Error('unknown-key:' + key);
  }
  if (typeof cfg.host !== 'string' || !cfg.host.trim()) throw new Error('invalid-host');
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) throw new Error('invalid-port');
  const maxRetries = cfg.maxRetries === undefined ? 3 : cfg.maxRetries;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) throw new Error('invalid-retries');
  const timeoutMs = cfg.timeoutMs === undefined ? 5000 : cfg.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error('invalid-timeout');
  return {
    host: cfg.host.trim(),
    maxRetries,
    port: cfg.port,
    timeoutMs,
  };
}
`,
      'src/transform.js': `import { parseConfig } from './parser.js';
import { validateConfig } from './validator.js';

export function migrateConfig(raw) {
  const parsed = parseConfig(raw);
  const v = validateConfig(parsed);
  return {
    host: v.host,
    maxRetries: v.maxRetries,
    port: v.port,
    timeoutMs: v.timeoutMs,
  };
}
`,
    },
  },
];

export const HARD_HELDOUT_CASES = [
  {
    id: 'hard-ho-01-schedule-window-merge',
    split: 'hard-heldout',
    title: 'Maintenance-window merger with midnight wrap, adjacent coalescing, and immutability',
    prompt: 'Implement maintenance-window evaluation across src/timezone.js, src/intervals.js, and src/schedule.js per docs/specs/schedule.md.',
    allowedFiles: ['src/timezone.js', 'src/intervals.js', 'src/schedule.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/schedule.md': `# Maintenance Window Schedule Spec

Three cooperating modules:
- \`src/timezone.js\`:
  - \`parseMinuteOfDay(hhmm)\`: parses strict \`HH:MM\` (00:00..23:59) into integer minutes \`0..1439\`; throws \`Error('invalid-time')\` otherwise.
- \`src/intervals.js\`:
  - \`expandWindow(win)\`: given \`{ start, end }\` in \`HH:MM\`, returns 1 or 2 half-open minute intervals \`[startMin, endMin)\` within \`[0, 1440)\`.
    - If \`startMin === endMin\`, throw \`Error('empty-window')\`.
    - If \`startMin < endMin\`, return \`[[startMin, endMin]]\`.
    - If \`startMin > endMin\` (midnight wrap), return \`[[startMin, 1440], [0, endMin]]\`.
  - \`mergeIntervals(intervals)\`: merges overlapping AND adjacent (\`next[0] <= cur[1]\`) intervals sorted by start ascending without mutating input.
- \`src/schedule.js\`:
  - \`evaluateSchedule(windows, queryTime)\`: merges all expanded windows and returns \`{ merged, inBlackout }\` where \`inBlackout\` is \`true\` iff \`start <= queryMin < end\` (half-open).
`,
      'src/timezone.js': `export function parseMinuteOfDay(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}
`,
      'src/intervals.js': `import { parseMinuteOfDay } from './timezone.js';
export function expandWindow(win) {
  return [[parseMinuteOfDay(win.start), parseMinuteOfDay(win.end)]];
}
export function mergeIntervals(intervals) {
  return intervals.slice();
}
`,
      'src/schedule.js': `import { parseMinuteOfDay } from './timezone.js';
import { expandWindow, mergeIntervals } from './intervals.js';
export function evaluateSchedule(windows, queryTime) {
  const merged = mergeIntervals(windows.flatMap(expandWindow));
  const q = parseMinuteOfDay(queryTime);
  return { merged, inBlackout: merged.some(([s, e]) => q >= s && q <= e) };
}
`,
    },
    publicChecks: [
      {
        module: 'src/schedule.js',
        export: 'evaluateSchedule',
        args: [[{ start: '02:00', end: '04:00' }], '03:00'],
        expected: { merged: [[120, 240]], inBlackout: true },
      },
    ],
    privateChecks: [
      {
        id: 'midnight-wrap-split-and-end-exclusive',
        module: 'src/schedule.js',
        export: 'evaluateSchedule',
        args: [[{ start: '23:00', end: '01:00' }], '01:00'],
        expected: { merged: [[0, 60], [1380, 1440]], inBlackout: false },
      },
      {
        id: 'adjacent-coalesce',
        module: 'src/intervals.js',
        export: 'mergeIntervals',
        args: [[[120, 180], [60, 120], [100, 150]]],
        expected: [[60, 180]],
      },
      {
        id: 'empty-window-throws',
        module: 'src/intervals.js',
        export: 'expandWindow',
        args: [{ start: '05:00', end: '05:00' }],
        throws: 'empty-window',
      },
      {
        id: 'invalid-time-throws',
        module: 'src/timezone.js',
        export: 'parseMinuteOfDay',
        args: ['24:00'],
        throws: 'invalid-time',
      },
      {
        id: 'midnight-wrap-start-inclusive',
        module: 'src/schedule.js',
        export: 'evaluateSchedule',
        args: [[{ start: '23:30', end: '00:30' }], '00:00'],
        expected: { merged: [[0, 30], [1410, 1440]], inBlackout: true },
      },
    ],
    referenceFiles: {
      'src/timezone.js': `export function parseMinuteOfDay(hhmm) {
  if (typeof hhmm !== 'string' || !/^([01]\\d|2[0-3]):([0-5]\\d)$/.test(hhmm)) {
    throw new Error('invalid-time');
  }
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}
`,
      'src/intervals.js': `import { parseMinuteOfDay } from './timezone.js';

export function expandWindow(win) {
  const s = parseMinuteOfDay(win?.start);
  const e = parseMinuteOfDay(win?.end);
  if (s === e) throw new Error('empty-window');
  if (s < e) return [[s, e]];
  return [[s, 1440], [0, e]];
}

export function mergeIntervals(intervals) {
  const sorted = intervals.map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [s, e] of sorted) {
    if (!out.length || s > out[out.length - 1][1]) {
      out.push([s, e]);
    } else if (e > out[out.length - 1][1]) {
      out[out.length - 1][1] = e;
    }
  }
  return out;
}
`,
      'src/schedule.js': `import { parseMinuteOfDay } from './timezone.js';
import { expandWindow, mergeIntervals } from './intervals.js';

export function evaluateSchedule(windows, queryTime) {
  const q = parseMinuteOfDay(queryTime);
  const merged = mergeIntervals(windows.flatMap(expandWindow));
  const inBlackout = merged.some(([s, e]) => q >= s && q < e);
  return { merged, inBlackout };
}
`,
    },
  },
  {
    id: 'hard-ho-02-token-key-rotation',
    split: 'hard-heldout',
    title: 'HMAC token signer/verifier with key rotation, revocation, and clock-skew bounds',
    prompt: 'Implement HMAC token signing and verification with key-ring rotation across src/keyring.js, src/codec.js, and src/tokens.js per docs/specs/tokens.md.',
    allowedFiles: ['src/keyring.js', 'src/codec.js', 'src/tokens.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/tokens.md': `# Token Key Rotation Spec

Three cooperating modules (use Node built-in \`node:crypto\`):
- \`src/keyring.js\`:
  - \`lookupKey(keyring, kid)\`: \`keyring\` is \`{ activeKid, keys: { [kid]: { secret, revoked } } }\`.
    - Use own-property lookup only (\`Object.hasOwn(keyring.keys, kid)\`).
    - If missing, throw \`Error('unknown-kid')\`.
    - If \`revoked === true\`, throw \`Error('revoked-kid')\`.
    - Return the secret string.
- \`src/codec.js\`:
  - \`encodePart(obj)\`: base64url-encodes JSON string of \`obj\`.
  - \`decodePart(str)\`: decodes base64url JSON string; throws \`Error('malformed-token')\` on invalid JSON or non-object.
- \`src/tokens.js\`:
  - \`signToken(keyring, payload, nowSec, ttlSec)\`: signs \`{ ...payload, iat: nowSec, exp: nowSec + ttlSec }\` with header \`{ alg: 'HS256', kid: keyring.activeKid }\`, using HMAC-SHA256 base64url over \`headerB64 + '.' + payloadB64\`.
  - \`verifyToken(keyring, token, nowSec, maxSkewSec = 30)\`:
    - Format must be exactly 3 dot-separated non-empty segments (else return \`{ ok: false, reason: 'malformed-token' }\`).
    - Decode header; require \`header.alg === 'HS256'\` and non-empty string \`header.kid\` (else \`'malformed-token'\`).
    - Resolve key via \`lookupKey(keyring, header.kid)\` (return \`{ ok: false, reason: err.message }\` on unknown/revoked kid).
    - Compute expected HMAC-SHA256 base64url and compare using \`crypto.timingSafeEqual\` after length check (else \`'bad-signature'\`).
    - Validate timing: if \`typeof payload.iat !== 'number' || typeof payload.exp !== 'number'\` return \`'malformed-token'\`.
    - Reject if \`nowSec + maxSkewSec < payload.iat\` (\`'not-yet-valid'\`) or \`nowSec - maxSkewSec >= payload.exp\` (\`'expired'\`).
    - Return \`{ ok: true, kid: header.kid, payload }\`.
`,
      'src/keyring.js': `export function lookupKey(keyring, kid) {
  const entry = keyring.keys[kid];
  if (!entry) throw new Error('unknown-kid');
  return entry.secret;
}
`,
      'src/codec.js': `export function encodePart(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}
export function decodePart(str) {
  return JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
}
`,
      'src/tokens.js': `import crypto from 'node:crypto';
import { lookupKey } from './keyring.js';
import { encodePart, decodePart } from './codec.js';

export function signToken(keyring, payload, nowSec, ttlSec) {
  const h = encodePart({ alg: 'HS256', kid: keyring.activeKid });
  const p = encodePart({ ...payload, iat: nowSec, exp: nowSec + ttlSec });
  const secret = lookupKey(keyring, keyring.activeKid);
  const sig = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  return h + '.' + p + '.' + sig;
}

export function verifyToken(keyring, token, nowSec, maxSkewSec = 30) {
  const [h, p, sig] = String(token).split('.');
  const header = decodePart(h);
  const payload = decodePart(p);
  const secret = lookupKey(keyring, header.kid);
  const expected = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  if (sig !== expected) return { ok: false, reason: 'bad-signature' };
  return { ok: true, kid: header.kid, payload };
}
`,
    },
    publicChecks: [
      {
        module: 'src/tokens.js',
        export: 'verifyToken',
        args: [
          { activeKid: 'k1', keys: { k1: { secret: 'secret-one', revoked: false } } },
          'eyJhbGciOiJIUzI1NiIsImtpZCI6ImsxIn0.eyJzdWIiOiJ1MSIsImlhdCI6MTAwLCJleHAiOjIwMH0.K0cR2u2vZ4dQ6fL9sW8rJ6hH2vQ1nX4tG7mC5kP3wY0',
          120,
        ],
        expected: { ok: false, reason: 'bad-signature' },
      },
    ],
    privateChecks: [
      {
        id: 'revoked-kid-rejected',
        module: 'src/keyring.js',
        export: 'lookupKey',
        args: [{ activeKid: 'k2', keys: { k1: { secret: 's1', revoked: true }, k2: { secret: 's2', revoked: false } } }, 'k1'],
        throws: 'revoked-kid',
      },
      {
        id: 'prototype-kid-unknown',
        module: 'src/keyring.js',
        export: 'lookupKey',
        args: [{ activeKid: 'k2', keys: { k2: { secret: 's2', revoked: false } } }, 'constructor'],
        throws: 'unknown-kid',
      },
      {
        id: 'malformed-token-parts',
        module: 'src/tokens.js',
        export: 'verifyToken',
        args: [{ activeKid: 'k1', keys: { k1: { secret: 's1', revoked: false } } }, 'a.b', 100],
        expected: { ok: false, reason: 'malformed-token' },
      },
      {
        id: 'malformed-decode-throws',
        module: 'src/codec.js',
        export: 'decodePart',
        args: ['bm90LWpzb24'],
        throws: 'malformed-token',
      },
    ],
    referenceFiles: {
      'src/keyring.js': `export function lookupKey(keyring, kid) {
  if (!keyring || typeof keyring.keys !== 'object' || keyring.keys === null || typeof kid !== 'string' || !Object.hasOwn(keyring.keys, kid)) {
    throw new Error('unknown-kid');
  }
  const entry = keyring.keys[kid];
  if (!entry || typeof entry.secret !== 'string') throw new Error('unknown-kid');
  if (entry.revoked === true) throw new Error('revoked-kid');
  return entry.secret;
}
`,
      'src/codec.js': `export function encodePart(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

export function decodePart(str) {
  if (typeof str !== 'string' || !str) throw new Error('malformed-token');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(str, 'base64url').toString('utf8'));
  } catch {
    throw new Error('malformed-token');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('malformed-token');
  }
  return parsed;
}
`,
      'src/tokens.js': `import crypto from 'node:crypto';
import { lookupKey } from './keyring.js';
import { encodePart, decodePart } from './codec.js';

export function signToken(keyring, payload, nowSec, ttlSec) {
  const secret = lookupKey(keyring, keyring.activeKid);
  const h = encodePart({ alg: 'HS256', kid: keyring.activeKid });
  const p = encodePart({ ...payload, iat: nowSec, exp: nowSec + ttlSec });
  const sig = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  return h + '.' + p + '.' + sig;
}

export function verifyToken(keyring, token, nowSec, maxSkewSec = 30) {
  if (typeof token !== 'string') return { ok: false, reason: 'malformed-token' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !part)) return { ok: false, reason: 'malformed-token' };
  const [h, p, sig] = parts;
  let header, payload;
  try {
    header = decodePart(h);
    payload = decodePart(p);
  } catch {
    return { ok: false, reason: 'malformed-token' };
  }
  if (header.alg !== 'HS256' || typeof header.kid !== 'string' || !header.kid) {
    return { ok: false, reason: 'malformed-token' };
  }
  let secret;
  try {
    secret = lookupKey(keyring, header.kid);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const expected = crypto.createHmac('sha256', secret).update(h + '.' + p).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, reason: 'bad-signature' };
  }
  if (typeof payload.iat !== 'number' || typeof payload.exp !== 'number') {
    return { ok: false, reason: 'malformed-token' };
  }
  if (nowSec + maxSkewSec < payload.iat) return { ok: false, reason: 'not-yet-valid' };
  if (nowSec - maxSkewSec >= payload.exp) return { ok: false, reason: 'expired' };
  return { ok: true, kid: header.kid, payload };
}
`,
    },
  },
];
