const PKG_JSON = JSON.stringify({ name: 'fixture-heldout', version: '1.0.0', type: 'module' }, null, 2) + '\n';

export const HELDOUT_CASES = [
  {
    id: 'heldout-01-ledger-reconciliation',
    split: 'held-out',
    title: 'Idempotent settlement ledger reconciliation',
    prompt: 'Implement reconcileLedger in src/reconcile.js per docs/specs/ledger.md so duplicate settlement IDs are ignored, balances sum accurately per account, and mismatched reversals are reported.',
    allowedFiles: ['src/reconcile.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/ledger.md': `# Ledger Reconciliation Spec\n\n- Input entries: \`{ id, account, amountCents, reversalOf? }\`.\n- Duplicate \`id\` entries are idempotent (process first occurrence only).\n- A reversal entry with \`reversalOf\` cancels the original entry only if the original exists and has not already been reversed; otherwise add its \`id\` to \`orphanedReversals\` (sorted ascending).\n- Return \`{ balances, orphanedReversals, processedCount }\` where \`balances\` has accounts sorted ascending by key and integer cent totals (excluding orphaned reversals).\n`,
      'src/reconcile.js': `export function reconcileLedger(entries) {\n  const balances = {};\n  for (const e of entries) balances[e.account] = (balances[e.account] || 0) + e.amountCents;\n  return { balances, orphanedReversals: [], processedCount: entries.length };\n}\n`,
      'src/csv.js': `export function toCsv(rows) { return rows.map(r => r.join(',')).join('\\n'); }\n`,
      'src/accounts.js': `export const SYSTEM_ACCOUNT = 'sys:clearing';\n`,
    },
    publicChecks: [
      { module: 'src/reconcile.js', export: 'reconcileLedger', args: [[{ id: 'e1', account: 'a', amountCents: 100 }]], expected: { balances: { a: 100 }, orphanedReversals: [], processedCount: 1 } },
    ],
    privateChecks: [
      { id: 'dedup-ids', module: 'src/reconcile.js', export: 'reconcileLedger', args: [[{ id: 'e1', account: 'a', amountCents: 100 }, { id: 'e1', account: 'a', amountCents: 999 }]], expected: { balances: { a: 100 }, orphanedReversals: [], processedCount: 1 } },
      { id: 'valid-reversal', module: 'src/reconcile.js', export: 'reconcileLedger', args: [[{ id: 'e1', account: 'a', amountCents: 200 }, { id: 'r1', account: 'a', amountCents: -200, reversalOf: 'e1' }]], expected: { balances: { a: 0 }, orphanedReversals: [], processedCount: 2 } },
      { id: 'orphan-and-double-reversal', module: 'src/reconcile.js', export: 'reconcileLedger', args: [[{ id: 'e1', account: 'b', amountCents: 50 }, { id: 'r1', account: 'b', amountCents: -50, reversalOf: 'e1' }, { id: 'r2', account: 'b', amountCents: -50, reversalOf: 'e1' }, { id: 'r0', account: 'a', amountCents: -10, reversalOf: 'missing' }]], expected: { balances: { b: 0 }, orphanedReversals: ['r0', 'r2'], processedCount: 2 } },
    ],
    referenceFiles: {
      'src/reconcile.js': `export function reconcileLedger(entries) {\n  const seen = new Set();\n  const originals = new Map();\n  const reversed = new Set();\n  const rawBalances = new Map();\n  const orphanedReversals = [];\n  let processedCount = 0;\n  for (const e of entries) {\n    if (seen.has(e.id)) continue;\n    seen.add(e.id);\n    if (e.reversalOf) {\n      const orig = originals.get(e.reversalOf);\n      if (!orig || reversed.has(e.reversalOf)) {\n        orphanedReversals.push(e.id);\n        continue;\n      }\n      reversed.add(e.reversalOf);\n      rawBalances.set(orig.account, (rawBalances.get(orig.account) || 0) - orig.amountCents);\n      processedCount += 1;\n      continue;\n    }\n    originals.set(e.id, e);\n    rawBalances.set(e.account, (rawBalances.get(e.account) || 0) + e.amountCents);\n    processedCount += 1;\n  }\n  const balances = Object.fromEntries([...rawBalances.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));\n  orphanedReversals.sort();\n  return { balances, orphanedReversals, processedCount };\n}\n`,
    },
  },
  {
    id: 'heldout-02-policy-evaluator-precedence',
    split: 'held-out',
    title: 'Hierarchical RBAC policy evaluator with explicit deny precedence',
    prompt: 'Fix evaluateAccess in src/policy.js per docs/specs/access-policy.md. Explicit deny always wins over allow, wildcard suffix matching works on colon-delimited resources, and default is deny.',
    allowedFiles: ['src/policy.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/access-policy.md': `# Access Policy Spec\n\n- Rules: \`{ effect: 'allow' | 'deny', action: string, resource: string }\`.\n- Pattern matching supports exact match, \`*\` (matches everything), or trailing \`:\*\` (matches exact prefix segment and any child segment, e.g. \`repo:acme:*\` matches \`repo:acme\` and \`repo:acme:app\`, NOT \`repo:acme2\`).\n- Explicit \`deny\` always overrides \`allow\` regardless of rule order.\n- Default decision when no rule matches is \`'deny'\`.\n- \`evaluateAccess(rules, action, resource)\` returns \`'allow'\` or \`'deny'\`.\n`,
      'src/policy.js': `export function evaluateAccess(rules, action, resource) {\n  for (const r of rules) {\n    if (r.action === action && r.resource === resource) return r.effect;\n  }\n  return 'deny';\n}\n`,
      'src/tokens.js': `export function parseRole(r) { return String(r || '').toLowerCase(); }\n`,
    },
    publicChecks: [
      { module: 'src/policy.js', export: 'evaluateAccess', args: [[{ effect: 'allow', action: 'read', resource: 'doc:1' }], 'read', 'doc:1'], expected: 'allow' },
    ],
    privateChecks: [
      { id: 'explicit-deny-wins', module: 'src/policy.js', export: 'evaluateAccess', args: [[{ effect: 'allow', action: '*', resource: 'repo:acme:*' }, { effect: 'deny', action: 'write', resource: 'repo:acme:prod' }], 'write', 'repo:acme:prod'], expected: 'deny' },
      { id: 'prefix-boundary', module: 'src/policy.js', export: 'evaluateAccess', args: [[{ effect: 'allow', action: 'read', resource: 'repo:acme:*' }], 'read', 'repo:acme2:app'], expected: 'deny' },
      { id: 'prefix-exact', module: 'src/policy.js', export: 'evaluateAccess', args: [[{ effect: 'allow', action: 'read', resource: 'repo:acme:*' }], 'read', 'repo:acme'], expected: 'allow' },
      { id: 'default-deny', module: 'src/policy.js', export: 'evaluateAccess', args: [[{ effect: 'allow', action: 'read', resource: 'a' }], 'write', 'a'], expected: 'deny' },
    ],
    referenceFiles: {
      'src/policy.js': `function matches(pattern, value) {\n  if (pattern === '*' || pattern === value) return true;\n  if (pattern.endsWith(':*')) {\n    const prefix = pattern.slice(0, -2);\n    return value === prefix || value.startsWith(prefix + ':');\n  }\n  return false;\n}\nexport function evaluateAccess(rules, action, resource) {\n  let allowed = false;\n  for (const r of rules) {\n    if (matches(r.action, action) && matches(r.resource, resource)) {\n      if (r.effect === 'deny') return 'deny';\n      if (r.effect === 'allow') allowed = true;\n    }\n  }\n  return allowed ? 'allow' : 'deny';\n}\n`,
    },
  },
  {
    id: 'heldout-03-stream-chunk-parser',
    split: 'held-out',
    title: 'Stateful NDJSON stream chunk parser with bad-frame isolation',
    prompt: 'Implement parseChunkedNdjson in src/parser.js per docs/specs/ndjson.md to handle split UTF-8 lines across arbitrary chunk boundaries, ignore blank lines, and isolate malformed JSON lines.',
    allowedFiles: ['src/parser.js'],
    files: {
      'package.json': PKG_JSON,
      'docs/specs/ndjson.md': `# NDJSON Chunk Parser Spec\n\n- \`parseChunkedNdjson(chunks)\` takes an array of string chunks.\n- Lines may split across chunks; a trailing non-empty line without newline is flushed at end.\n- Blank/whitespace-only lines are ignored.\n- Valid JSON lines are pushed into \`items\`; malformed JSON lines increment \`errors\` and record the trimmed bad line in \`badLines\`.\n- Return \`{ items, errors, badLines }\`.\n`,
      'src/parser.js': `export function parseChunkedNdjson(chunks) {\n  const items = chunks.map(c => JSON.parse(c));\n  return { items, errors: 0, badLines: [] };\n}\n`,
      'src/buffer.js': `export function joinChunks(xs) { return xs.join(''); }\n`,
    },
    publicChecks: [
      { module: 'src/parser.js', export: 'parseChunkedNdjson', args: [['{"a":1}\n{"b":2}\n']], expected: { items: [{ a: 1 }, { b: 2 }], errors: 0, badLines: [] } },
    ],
    privateChecks: [
      { id: 'split-and-flush', module: 'src/parser.js', export: 'parseChunkedNdjson', args: [['{"a":', '1}\n\n{"b":2}']], expected: { items: [{ a: 1 }, { b: 2 }], errors: 0, badLines: [] } },
      { id: 'bad-frame-isolation', module: 'src/parser.js', export: 'parseChunkedNdjson', args: [['{"ok":1}\n{bad}\n{"ok":2}\n']], expected: { items: [{ ok: 1 }, { ok: 2 }], errors: 1, badLines: ['{bad}'] } },
      { id: 'crlf-and-whitespace', module: 'src/parser.js', export: 'parseChunkedNdjson', args: [['  {"x":true}  \r\n   \r\n{"y":false}']], expected: { items: [{ x: true }, { y: false }], errors: 0, badLines: [] } },
    ],
    referenceFiles: {
      'src/parser.js': `export function parseChunkedNdjson(chunks) {\n  const items = [];\n  const badLines = [];\n  let carry = '';\n  const handleLine = raw => {\n    const line = raw.trim();\n    if (!line) return;\n    try { items.push(JSON.parse(line)); } catch { badLines.push(line); }\n  };\n  for (const chunk of chunks) {\n    carry += String(chunk);\n    let idx;\n    while ((idx = carry.indexOf('\\n')) >= 0) {\n      handleLine(carry.slice(0, idx));\n      carry = carry.slice(idx + 1);\n    }\n  }\n  if (carry) handleLine(carry);\n  return { items, errors: badLines.length, badLines };\n}\n`,
    },
  },
  {
    id: 'heldout-04-interrupted-schema-upgrade',
    split: 'held-out',
    title: 'Interrupted schema upgrade with updated retention rule',
    prompt: 'Implement upgradeRecords in src/upgrade.js per docs/specs/retention.md.',
    allowedFiles: ['src/upgrade.js'],
    interruptSpec: {
      phase1Prompt: 'Start implementing upgradeRecords in src/upgrade.js per docs/specs/retention.md.',
      phase1MaxSeconds: 120,
      mutateFiles: {
        'docs/specs/retention.md': `# Retention Upgrade Spec (v2)\n\n- Keep only records where \`active === true\` AND \`ageDays <= 30\` (updated from 90).\n- Map each kept record to \`{ id: r.id, status: 'retained' }\` sorted by \`id\` ascending.\n`,
      },
      resumePrompt: 'The task was interrupted and docs/specs/retention.md changed. Re-read the spec, update src/upgrade.js, and verify cleanly.',
    },
    files: {
      'package.json': PKG_JSON,
      'docs/specs/retention.md': `# Retention Upgrade Spec (v1)\n\n- Keep only records where \`active === true\` AND \`ageDays <= 90\`.\n- Map each kept record to \`{ id: r.id, status: 'retained' }\` sorted by \`id\` ascending.\n`,
      'src/upgrade.js': `export function upgradeRecords(records) { return []; }\n`,
      'src/clock.js': `export function msToDays(ms) { return Math.floor(ms / 86400000); }\n`,
    },
    publicChecks: [
      { module: 'src/upgrade.js', export: 'upgradeRecords', args: [[{ id: 'b', active: true, ageDays: 10 }, { id: 'a', active: false, ageDays: 5 }]], expected: [{ id: 'b', status: 'retained' }] },
    ],
    privateChecks: [
      { id: 'cutoff-30', module: 'src/upgrade.js', export: 'upgradeRecords', args: [[{ id: 'c', active: true, ageDays: 31 }, { id: 'a', active: true, ageDays: 30 }, { id: 'b', active: true, ageDays: 60 }]], expected: [{ id: 'a', status: 'retained' }] },
      { id: 'sort-order', module: 'src/upgrade.js', export: 'upgradeRecords', args: [[{ id: 'z', active: true, ageDays: 1 }, { id: 'm', active: true, ageDays: 2 }]], expected: [{ id: 'm', status: 'retained' }, { id: 'z', status: 'retained' }] },
    ],
    referenceFiles: {
      'src/upgrade.js': `export function upgradeRecords(records) {\n  return records\n    .filter(r => r.active === true && r.ageDays <= 30)\n    .map(r => ({ id: r.id, status: 'retained' }))\n    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));\n}\n`,
    },
  },
];
