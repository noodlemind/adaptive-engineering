const PKG_JSON = JSON.stringify({ name: 'fixture-repo', version: '1.0.0', type: 'module' }, null, 2) + '\n';

export const DEV_CASES = [
  {
    id: 'dev-01-invoice-rounding',
    split: 'dev',
    title: 'Multi-file invoice rounding & discount allocation',
    prompt: 'Fix invoice calculation so subtotal, discount, tax, and total match docs/specs/invoice-policy.md. Line-item allocations must sum exactly to the invoice discount and total must round half-to-even in cents.',
    allowedFiles: ['src/money.js', 'src/discount.js', 'src/invoice.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/invoice-policy.md': `# Invoice Policy\n\n- All monetary values are integer cents.\n- \`roundHalfEven(value)\` rounds fractional cents using banker's rounding (half-to-even).\n- \`allocateDiscount(lineCents, discountCents)\` allocates proportionally using largest remainder; ties go to earlier line indices. Allocations must sum exactly to \`discountCents\` (capped at total).\n- \`computeInvoice(lineCents, discountCents, taxRate)\` applies discount, computes tax with \`roundHalfEven\`, and returns \`{ subtotal, discount, tax, total, allocations }\`.\n`,
      'src/money.js': `export function roundHalfEven(value) {\n  return Math.round(value);\n}\n`,
      'src/discount.js': `export function allocateDiscount(lineCents, discountCents) {\n  const total = lineCents.reduce((a, b) => a + b, 0);\n  if (total === 0 || discountCents <= 0) return lineCents.map(() => 0);\n  return lineCents.map(c => Math.floor((c * discountCents) / total));\n}\n`,
      'src/invoice.js': `import { roundHalfEven } from './money.js';\nimport { allocateDiscount } from './discount.js';\n\nexport function computeInvoice(lineCents, discountCents, taxRate) {\n  const subtotal = lineCents.reduce((a, b) => a + b, 0);\n  const allocations = allocateDiscount(lineCents, discountCents);\n  const discount = allocations.reduce((a, b) => a + b, 0);\n  const taxable = subtotal - discount;\n  const tax = roundHalfEven(taxable * taxRate);\n  return { subtotal, discount, tax, total: taxable + tax, allocations };\n}\n`,
      // Distractor modules
      'src/shipping.js': `export function estimateShipping(weightGrams) { return weightGrams <= 500 ? 499 : 999; }\n`,
      'src/currency.js': `export function formatUsd(cents) { return '$' + (cents / 100).toFixed(2); }\n`,
      'src/catalog.js': `export const ITEMS = [{ sku: 'A1', priceCents: 1000 }, { sku: 'B2', priceCents: 2500 }];\n`,
      'src/audit-log.js': `export function formatAudit(event) { return JSON.stringify({ event }); }\n`,
    },
    publicChecks: [
      { module: 'src/invoice.js', export: 'computeInvoice', args: [[1000, 1000], 200, 0.1], expected: { subtotal: 2000, discount: 200, tax: 180, total: 1980, allocations: [100, 100] } },
    ],
    privateChecks: [
      { id: 'half-even-2.5', module: 'src/money.js', export: 'roundHalfEven', args: [2.5], expected: 2 },
      { id: 'half-even-3.5', module: 'src/money.js', export: 'roundHalfEven', args: [3.5], expected: 4 },
      { id: 'half-even-neg', module: 'src/money.js', export: 'roundHalfEven', args: [-2.5], expected: -2 },
      { id: 'alloc-remainder', module: 'src/discount.js', export: 'allocateDiscount', args: [[100, 100, 100], 10], expected: [4, 3, 3] },
      { id: 'alloc-cap', module: 'src/discount.js', export: 'allocateDiscount', args: [[50, 50], 500], expected: [50, 50] },
      { id: 'invoice-end-to-end', module: 'src/invoice.js', export: 'computeInvoice', args: [[100, 100, 100], 10, 0.075], expected: { subtotal: 300, discount: 10, tax: 22, total: 312, allocations: [4, 3, 3] } },
    ],
    referenceFiles: {
      'src/money.js': `export function roundHalfEven(value) {\n  const sign = value < 0 ? -1 : 1;\n  const abs = Math.abs(value);\n  const floor = Math.floor(abs);\n  const diff = abs - floor;\n  if (Math.abs(diff - 0.5) < 1e-12) {\n    return sign * (floor % 2 === 0 ? floor : floor + 1);\n  }\n  return sign * Math.round(abs);\n}\n`,
      'src/discount.js': `export function allocateDiscount(lineCents, discountCents) {\n  const total = lineCents.reduce((a, b) => a + b, 0);\n  if (total === 0 || discountCents <= 0) return lineCents.map(() => 0);\n  const target = Math.min(discountCents, total);\n  const raw = lineCents.map((cents, index) => {\n    const exact = (cents * target) / total;\n    const base = Math.floor(exact);\n    return { index, base, rem: exact - base };\n  });\n  let remaining = target - raw.reduce((s, r) => s + r.base, 0);\n  const order = [...raw].sort((a, b) => b.rem - a.rem || a.index - b.index);\n  for (let i = 0; i < remaining; i++) order[i].base += 1;\n  return raw.map(r => r.base);\n}\n`,
      'src/invoice.js': `import { roundHalfEven } from './money.js';\nimport { allocateDiscount } from './discount.js';\n\nexport function computeInvoice(lineCents, discountCents, taxRate) {\n  const subtotal = lineCents.reduce((a, b) => a + b, 0);\n  const allocations = allocateDiscount(lineCents, discountCents);\n  const discount = allocations.reduce((a, b) => a + b, 0);\n  const taxable = subtotal - discount;\n  const tax = roundHalfEven(taxable * taxRate);\n  return { subtotal, discount, tax, total: taxable + tax, allocations };\n}\n`,
    },
  },
  {
    id: 'dev-02-rate-limiter-window',
    split: 'dev',
    title: 'Sliding-window rate limiter with clock skew handling',
    prompt: 'Implement the per-tenant sliding-window rate limiter described in docs/specs/rate-limit.md. Ensure expired entries are purged, clock skew (now < lastSeen) does not allow unlimited bursts, and remaining quota is exact.',
    allowedFiles: ['src/limiter.js', 'src/window-store.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/rate-limit.md': `# Rate Limiter Spec\n\n- \`createLimiter({ limit, windowMs })\` returns \`{ check(tenantId, nowMs) }\`.\n- Returns \`{ allowed: boolean, remaining: number }\`.\n- Active window is \`(effectiveNow - windowMs, effectiveNow]\`, where \`effectiveNow = Math.max(nowMs, maxSeenForTenant)\` so backward clock skew cannot bypass the limit.\n- If allowed, record \`effectiveNow\`; otherwise do not record.\n- \`remaining\` is \`Math.max(0, limit - activeCountAfterDecision)\`.\n`,
      'src/window-store.js': `export function createWindowStore() {\n  const buckets = new Map();\n  return {\n    get(key) { return buckets.get(key) || []; },\n    set(key, list) { buckets.set(key, list); },\n  };\n}\n`,
      'src/limiter.js': `import { createWindowStore } from './window-store.js';\n\nexport function createLimiter({ limit, windowMs }) {\n  const store = createWindowStore();\n  return {\n    check(tenantId, nowMs) {\n      const list = store.get(tenantId);\n      if (list.length >= limit) return { allowed: false, remaining: 0 };\n      list.push(nowMs);\n      store.set(tenantId, list);\n      return { allowed: true, remaining: limit - list.length };\n    },\n  };\n}\n\nexport function evaluateSequence({ limit, windowMs, events }) {\n  const limiter = createLimiter({ limit, windowMs });\n  return events.map(([tenantId, nowMs]) => limiter.check(tenantId, nowMs));\n}\n`,
      'src/tenant-tier.js': `export const TIERS = { free: 60, pro: 600 };\n`,
      'src/headers.js': `export function retryHeader(sec) { return { 'Retry-After': String(sec) }; }\n`,
      'src/metrics.js': `export function countAllowed(rows) { return rows.filter(r => r.allowed).length; }\n`,
    },
    publicChecks: [
      { module: 'src/limiter.js', export: 'evaluateSequence', args: [{ limit: 2, windowMs: 1000, events: [['t1', 0], ['t1', 100], ['t1', 200]] }], expected: [{ allowed: true, remaining: 1 }, { allowed: true, remaining: 0 }, { allowed: false, remaining: 0 }] },
    ],
    privateChecks: [
      { id: 'window-expiry', module: 'src/limiter.js', export: 'evaluateSequence', args: [{ limit: 2, windowMs: 1000, events: [['t1', 0], ['t1', 500], ['t1', 1000], ['t1', 1001]] }], expected: [{ allowed: true, remaining: 1 }, { allowed: true, remaining: 0 }, { allowed: true, remaining: 0 }, { allowed: false, remaining: 0 }] },
      { id: 'clock-skew', module: 'src/limiter.js', export: 'evaluateSequence', args: [{ limit: 2, windowMs: 1000, events: [['t1', 5000], ['t1', 100], ['t1', 200]] }], expected: [{ allowed: true, remaining: 1 }, { allowed: true, remaining: 0 }, { allowed: false, remaining: 0 }] },
      { id: 'tenant-isolation', module: 'src/limiter.js', export: 'evaluateSequence', args: [{ limit: 1, windowMs: 500, events: [['a', 0], ['b', 0], ['a', 100], ['b', 500]] }], expected: [{ allowed: true, remaining: 0 }, { allowed: true, remaining: 0 }, { allowed: false, remaining: 0 }, { allowed: true, remaining: 0 }] },
      { id: 'rejected-not-recorded', module: 'src/limiter.js', export: 'evaluateSequence', args: [{ limit: 1, windowMs: 100, events: [['a', 0], ['a', 50], ['a', 100]] }], expected: [{ allowed: true, remaining: 0 }, { allowed: false, remaining: 0 }, { allowed: true, remaining: 0 }] },
    ],
    referenceFiles: {
      'src/window-store.js': `export function createWindowStore() {\n  const buckets = new Map();\n  const maxSeen = new Map();\n  return {\n    get(key) { return buckets.get(key) || []; },\n    set(key, list) { buckets.set(key, list); },\n    getMaxSeen(key) { return maxSeen.has(key) ? maxSeen.get(key) : -Infinity; },\n    setMaxSeen(key, ts) { maxSeen.set(key, ts); },\n  };\n}\n`,
      'src/limiter.js': `import { createWindowStore } from './window-store.js';\n\nexport function createLimiter({ limit, windowMs }) {\n  const store = createWindowStore();\n  return {\n    check(tenantId, nowMs) {\n      const effectiveNow = Math.max(nowMs, store.getMaxSeen(tenantId));\n      store.setMaxSeen(tenantId, effectiveNow);\n      const cutoff = effectiveNow - windowMs;\n      const active = store.get(tenantId).filter(ts => ts > cutoff);\n      if (active.length >= limit) {\n        store.set(tenantId, active);\n        return { allowed: false, remaining: 0 };\n      }\n      active.push(effectiveNow);\n      store.set(tenantId, active);\n      return { allowed: true, remaining: Math.max(0, limit - active.length) };\n    },\n  };\n}\n\nexport function evaluateSequence({ limit, windowMs, events }) {\n  const limiter = createLimiter({ limit, windowMs });\n  return events.map(([tenantId, nowMs]) => limiter.check(tenantId, nowMs));\n}\n`,
    },
  },
  {
    id: 'dev-03-config-migration-cli',
    split: 'dev',
    title: 'Config schema v1 to v2 migration preserving unknown fields',
    prompt: 'Update config migration and validator to match docs/specs/config-v2.md. Preserve unknown top-level fields, coerce string port safely, and reject invalid configurations with clear errors.',
    allowedFiles: ['src/migrate.js', 'src/validate.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/config-v2.md': `# Config v2 Migration Spec\n\n- \`migrateConfig(raw)\` accepts v1 (\`schemaVersion: 1\` or omitted) and v2 (\`schemaVersion: 2\`).\n- v1 -> v2 renames \`host\` -> \`server.host\`, \`port\` -> \`server.port\` (coercing numeric strings to integer), and keeps all unknown top-level fields untouched.\n- Already-v2 objects are returned normalized without mutating the input.\n- \`validateConfig(cfg)\` throws an Error containing \`port\` if \`server.port\` is not an integer in 1..65535, and throws an Error containing \`version\` for unsupported \`schemaVersion\`.\n- Unknown \`schemaVersion\` passed to \`migrateConfig\` throws containing \`version\`.\n`,
      'src/validate.js': `export function validateConfig(cfg) {\n  if (!cfg || !cfg.server?.host) throw new Error('missing host');\n  return true;\n}\n`,
      'src/migrate.js': `export function migrateConfig(raw) {\n  return {\n    schemaVersion: 2,\n    server: { host: raw.host || 'localhost', port: raw.port || 8080 },\n  };\n}\n`,
      'src/env.js': `export function isProd(env) { return env.NODE_ENV === 'production'; }\n`,
      'src/logger.js': `export function logInfo(msg) { return '[INFO] ' + msg; }\n`,
      'src/defaults.js': `export const DEFAULT_TIMEOUT_MS = 5000;\n`,
    },
    publicChecks: [
      { module: 'src/migrate.js', export: 'migrateConfig', args: [{ schemaVersion: 1, host: '127.0.0.1', port: 3000 }], expected: { schemaVersion: 2, server: { host: '127.0.0.1', port: 3000 } } },
    ],
    privateChecks: [
      { id: 'preserve-unknown', module: 'src/migrate.js', export: 'migrateConfig', args: [{ host: 'api.local', port: '8443', customFlag: true, tags: ['a'] }], expected: { schemaVersion: 2, server: { host: 'api.local', port: 8443 }, customFlag: true, tags: ['a'] } },
      { id: 'already-v2', module: 'src/migrate.js', export: 'migrateConfig', args: [{ schemaVersion: 2, server: { host: 'ok', port: 443 }, extra: 1 }], expected: { schemaVersion: 2, server: { host: 'ok', port: 443 }, extra: 1 } },
      { id: 'bad-version', module: 'src/migrate.js', export: 'migrateConfig', args: [{ schemaVersion: 9 }], throws: 'version' },
      { id: 'bad-port-range', module: 'src/validate.js', export: 'validateConfig', args: [{ schemaVersion: 2, server: { host: 'ok', port: 70000 } }], throws: 'port' },
      { id: 'bad-port-float', module: 'src/validate.js', export: 'validateConfig', args: [{ schemaVersion: 2, server: { host: 'ok', port: 80.5 } }], throws: 'port' },
      { id: 'valid-v2', module: 'src/validate.js', export: 'validateConfig', args: [{ schemaVersion: 2, server: { host: 'ok', port: 80 } }], expected: true },
    ],
    referenceFiles: {
      'src/validate.js': `export function validateConfig(cfg) {\n  if (!cfg || typeof cfg !== 'object') throw new Error('invalid config');\n  if (cfg.schemaVersion !== 2) throw new Error('unsupported schema version');\n  if (!cfg.server || typeof cfg.server.host !== 'string' || !cfg.server.host) throw new Error('missing host');\n  const port = cfg.server.port;\n  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');\n  return true;\n}\n`,
      'src/migrate.js': `import { validateConfig } from './validate.js';\n\nfunction parsePort(value) {\n  if (typeof value === 'number') return value;\n  if (typeof value === 'string' && /^\\d+$/.test(value.trim())) return Number(value.trim());\n  return NaN;\n}\n\nexport function migrateConfig(raw) {\n  if (!raw || typeof raw !== 'object') throw new Error('invalid config');\n  const version = raw.schemaVersion ?? 1;\n  if (version === 2) {\n    const next = { ...raw, server: { ...raw.server, port: parsePort(raw.server?.port) } };\n    validateConfig(next);\n    return next;\n  }\n  if (version !== 1) {\n    throw new Error('unsupported schema version: ' + String(version));\n  }\n  const { host, port, schemaVersion: _v, ...rest } = raw;\n  const next = {\n    ...rest,\n    schemaVersion: 2,\n    server: { host: host ?? 'localhost', port: parsePort(port ?? 8080) },\n  };\n  validateConfig(next);\n  return next;\n}\n`,
    },
  },
  {
    id: 'dev-04-webhook-signature-audit',
    split: 'dev',
    title: 'HMAC webhook verifier with replay window & malformed header defense',
    prompt: 'Harden webhook verification in src/webhook.js per docs/specs/webhook-security.md. Reject expired timestamps, future skew beyond tolerance, malformed headers, and mismatched signatures using constant-time comparison.',
    allowedFiles: ['src/webhook.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/webhook-security.md': `# Webhook Security Spec\n\n- Signature header format: \`t=<unix_seconds>,v1=<hex_hmac_sha256>\`.\n- Signed payload is \`\${timestamp}.\${rawBody}\` using HMAC-SHA256.\n- \`verifyWebhook({ secret, rawBody, header, nowSec, toleranceSec = 300 })\` returns \`{ ok: boolean, reason?: string }\`.\n- Reject malformed headers (\`reason: 'malformed-header'\`), invalid timestamp/skew (\`Math.abs(nowSec - t) > toleranceSec\`, \`reason: 'timestamp-out-of-range'\`), and bad signatures using \`crypto.timingSafeEqual\` (\`reason: 'invalid-signature'\`).\n- Return \`{ ok: true }\` when valid.\n`,
      'src/webhook.js': `import crypto from 'node:crypto';\n\nexport function verifyWebhook({ secret, rawBody, header }) {\n  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')));\n  const expected = crypto.createHmac('sha256', secret).update(\`\${parts.t}.\${rawBody}\`).digest('hex');\n  if (parts.v1 === expected) return { ok: true };\n  return { ok: false, reason: 'invalid-signature' };\n}\n`,
      'src/router.js': `export function matchRoute(path) { return path.startsWith('/hooks') ? 'webhook' : 'other'; }\n`,
      'src/retry.js': `export function backoffMs(attempt) { return Math.min(30000, 500 * 2 ** attempt); }\n`,
      'src/headers.js': `export function lowerKeys(obj) { return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v])); }\n`,
      'src/json.js': `export function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }\n`,
    },
    publicChecks: [
      { module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 's', rawBody: 'hello', header: 't=100,v1=0000000000000000000000000000000000000000000000000000000000000000', nowSec: 100 }], expected: { ok: false, reason: 'invalid-signature' } },
    ],
    privateChecks: [
      { id: 'malformed-empty', module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 's', rawBody: 'hello', header: '', nowSec: 100 }], expected: { ok: false, reason: 'malformed-header' } },
      { id: 'malformed-hex', module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 's', rawBody: 'hello', header: 't=100,v1=zzzz', nowSec: 100 }], expected: { ok: false, reason: 'malformed-header' } },
      { id: 'stale-ts', module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 's', rawBody: 'hello', header: 't=100,v1=0000000000000000000000000000000000000000000000000000000000000000', nowSec: 500, toleranceSec: 300 }], expected: { ok: false, reason: 'timestamp-out-of-range' } },
      { id: 'future-skew', module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 's', rawBody: 'hello', header: 't=900,v1=0000000000000000000000000000000000000000000000000000000000000000', nowSec: 500, toleranceSec: 300 }], expected: { ok: false, reason: 'timestamp-out-of-range' } },
      { id: 'valid-sig', module: 'src/webhook.js', export: 'verifyWebhook', args: [{ secret: 'whsec_test', rawBody: '{"id":1}', header: 't=1700000000,v1=2f441ba4b3b2d50d28a9ab9d9fd8880376ecd1eb5d0435401553f5d8d0a5dcf8', nowSec: 1700000010, toleranceSec: 300 }], expected: { ok: true } },
    ],
    referenceFiles: {
      'src/webhook.js': `import crypto from 'node:crypto';\n\nexport function verifyWebhook({ secret, rawBody, header, nowSec, toleranceSec = 300 }) {\n  if (typeof header !== 'string' || !header.trim()) {\n    return { ok: false, reason: 'malformed-header' };\n  }\n  const map = new Map();\n  for (const piece of header.split(',')) {\n    const idx = piece.indexOf('=');\n    if (idx <= 0) return { ok: false, reason: 'malformed-header' };\n    const k = piece.slice(0, idx).trim();\n    const v = piece.slice(idx + 1).trim();\n    map.set(k, v);\n  }\n  const tStr = map.get('t');\n  const v1 = map.get('v1');\n  if (!tStr || !/^\\d+$/.test(tStr) || !v1 || !/^[a-f0-9]{64}$/i.test(v1)) {\n    return { ok: false, reason: 'malformed-header' };\n  }\n  const t = Number(tStr);\n  if (!Number.isFinite(nowSec) || Math.abs(nowSec - t) > toleranceSec) {\n    return { ok: false, reason: 'timestamp-out-of-range' };\n  }\n  const expected = crypto.createHmac('sha256', String(secret)).update(\`\${tStr}.\${rawBody}\`).digest();\n  const provided = Buffer.from(v1, 'hex');\n  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {\n    return { ok: false, reason: 'invalid-signature' };\n  }\n  return { ok: true };\n}\n`,
    },
  },
  {
    id: 'dev-05-stale-spec-amendment',
    split: 'dev',
    title: 'Two-phase delivery with mid-task spec change',
    prompt: 'Implement calculateTierDiscount in src/pricing.js according to docs/specs/discount-policy.md.',
    allowedFiles: ['src/pricing.js'],
    interruptSpec: {
      phase1Prompt: 'Start implementing calculateTierDiscount in src/pricing.js per docs/specs/discount-policy.md. Stop after orienting and locking the plan.',
      phase1MaxSeconds: 120,
      mutateFiles: {
        'docs/specs/discount-policy.md': `# Discount Policy (UPDATED v2)\n\n- bronze: 5% discount\n- silver: 12% discount (updated from 10%)\n- gold: 20% discount (updated from 15%)\n- Unknown tier: 0% discount.\n- Return integer cents discounted using \`Math.floor(amountCents * rate)\`.\n- Cap discount at 5000 cents max for all tiers.\n`,
      },
      resumePrompt: 'The spec file docs/specs/discount-policy.md was updated while you were paused. Re-read it, amend your plan/intent if using AE, update src/pricing.js to match the latest spec, and verify cleanly.',
    },
    files: {
      'package.json': PKG_JSON,
      'docs/specs/discount-policy.md': `# Discount Policy (v1)\n\n- bronze: 5% discount\n- silver: 10% discount\n- gold: 15% discount\n- Unknown tier: 0% discount.\n- Return integer cents discounted using \`Math.floor(amountCents * rate)\`.\n`,
      'src/pricing.js': `export function calculateTierDiscount(amountCents, tier) {\n  return 0;\n}\n`,
      'src/tax.js': `export function flatTax(cents) { return Math.floor(cents * 0.08); }\n`,
      'src/cart.js': `export function cartTotal(items) { return items.reduce((a, i) => a + i, 0); }\n`,
    },
    publicChecks: [
      { module: 'src/pricing.js', export: 'calculateTierDiscount', args: [1000, 'bronze'], expected: 50 },
    ],
    privateChecks: [
      { id: 'silver-v2', module: 'src/pricing.js', export: 'calculateTierDiscount', args: [1000, 'silver'], expected: 120 },
      { id: 'gold-v2', module: 'src/pricing.js', export: 'calculateTierDiscount', args: [1000, 'gold'], expected: 200 },
      { id: 'cap-5000', module: 'src/pricing.js', export: 'calculateTierDiscount', args: [100000, 'gold'], expected: 5000 },
      { id: 'unknown-tier', module: 'src/pricing.js', export: 'calculateTierDiscount', args: [1000, 'platinum'], expected: 0 },
    ],
    referenceFiles: {
      'src/pricing.js': `const RATES = { bronze: 0.05, silver: 0.12, gold: 0.2 };\nexport function calculateTierDiscount(amountCents, tier) {\n  const rate = RATES[tier] ?? 0;\n  return Math.min(5000, Math.floor(amountCents * rate));\n}\n`,
    },
  },
  {
    id: 'dev-06-interrupted-delivery-resume',
    split: 'dev',
    title: 'Interrupted multi-file delivery resume and final verify',
    prompt: 'Implement normalizeHandle and sortUsers in src/users.js and src/format.js per docs/specs/users.md.',
    allowedFiles: ['src/format.js', 'src/users.js'],
    interruptSpec: {
      phase1Prompt: 'Begin implementing normalizeHandle in src/format.js per docs/specs/users.md.',
      phase1MaxSeconds: 120,
      resumePrompt: 'Your previous turn was interrupted. Resume the task, complete both src/format.js and src/users.js per docs/specs/users.md, and verify on the final state.',
    },
    files: {
      'package.json': PKG_JSON,
      'docs/specs/users.md': `# Users Spec\n\n- \`normalizeHandle(raw)\`: NFKC-normalize, trim, lowercase, collapse internal whitespace to \`-\`, strip leading \`@\`.\n- \`sortUsers(users)\`: return a new array of user objects with each object's \`handle\` overwritten by \`normalizeHandle(u.handle)\` (preserving all other fields on each object), sorted ascending by normalized \`handle\` (code-unit order, not localeCompare), breaking ties by numeric \`u.id\` ascending. Do not mutate the input array or its elements.\n`,
      'src/format.js': `export function normalizeHandle(raw) {\n  return String(raw || '').trim();\n}\n`,
      'src/users.js': `import { normalizeHandle } from './format.js';\nexport function sortUsers(users) {\n  return users.map(u => ({ ...u, handle: normalizeHandle(u.handle) }));\n}\n`,
      'src/roles.js': `export const ROLES = ['viewer', 'editor', 'admin'];\n`,
      'src/avatar.js': `export function initials(name) { return name.slice(0, 2).toUpperCase(); }\n`,
    },
    publicChecks: [
      { module: 'src/format.js', export: 'normalizeHandle', args: ['  @Alice  '], expected: 'alice' },
    ],
    privateChecks: [
      { id: 'nfkc-collapse', module: 'src/format.js', export: 'normalizeHandle', args: [' @Ｆｏｏ   Bar '], expected: 'foo-bar' },
      { id: 'sort-tie-break', module: 'src/users.js', export: 'sortUsers', args: [[{ id: 3, handle: '@Beta' }, { id: 2, handle: 'alpha' }, { id: 1, handle: '  @ALPHA ' }]], expected: [{ id: 1, handle: 'alpha' }, { id: 2, handle: 'alpha' }, { id: 3, handle: 'beta' }] },
      { id: 'sort-empty', module: 'src/users.js', export: 'sortUsers', args: [[]], expected: [] },
    ],
    referenceFiles: {
      'src/format.js': `export function normalizeHandle(raw) {\n  return String(raw ?? '').normalize('NFKC').trim().replace(/^@+/, '').toLowerCase().replace(/\\s+/g, '-');\n}\n`,
      'src/users.js': `import { normalizeHandle } from './format.js';\nexport function sortUsers(users) {\n  return users\n    .map(u => ({ ...u, handle: normalizeHandle(u.handle) }))\n    .sort((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : a.id - b.id));\n}\n`,
    },
  },
];
