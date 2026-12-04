import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertNoSymlinkAncestors, canonicalPath, readFileNoFollow, writeFileContained } from '../fs-safe.mjs';
import { harnessGlobalHome } from '../paths.mjs';
import { dirExists, fileExists } from '../project-layout.mjs';
import { scanSecrets } from '../secret-scan.mjs';
import { tokenize } from '../tokenize.mjs';
import { inertLine, normalizeSlug } from './store.mjs';
import { PERSONAL_MEMORY_DIRECTORY, listPersonalMemoryFiles, personalMemoryFileState, removePersonalMemoryFile } from './store-io.mjs';

export const MEMORY_SCOPES = ['personal', 'workspace'];
export const invalidMemoryScope = scope => scope != null && !MEMORY_SCOPES.includes(scope);
export const MEMORY_SCOPE_ERROR = '--scope must be personal or workspace';

const MEMORY_ID = /^[a-z0-9-]{1,60}\/[a-z0-9-]{1,60}$/;
const CLAIM_BYTES = 1200;
const TRIGGER_BYTES = 256;
const RECORD_BYTES = 4096;

const memoryId = (domain, trigger) => `${normalizeSlug(domain || 'general')}/${normalizeSlug(trigger)}`;
const filename = id => `${createHash('sha256').update(id).digest('hex')}.json`;

function containingCheckout(workspace) {
  let directory = canonicalPath(workspace);
  while (true) {
    if (dirExists(directory, '.git') || fileExists(directory, '.git')) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function location(workspace, home) {
  const base = path.resolve(home || harnessGlobalHome());
  const checkout = containingCheckout(workspace);
  if (checkout) {
    const relative = path.relative(checkout, base);
    if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new Error('Personal memory requires an AE home outside the checkout');
    }
  }
  if (!assertNoSymlinkAncestors(path.parse(base).root, path.relative(path.parse(base).root, base))) {
    throw new Error('Personal memory home is unsafe or symlinked');
  }
  const directory = assertNoSymlinkAncestors(base, PERSONAL_MEMORY_DIRECTORY);
  if (!directory) throw new Error('Personal memory directory is unsafe or symlinked');
  return { base, directory };
}

function validLine(text, limit) {
  return typeof text === 'string' && text.trim() && Buffer.byteLength(text, 'utf8') <= limit
    && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(text);
}

function readMemory(file, directory) {
  try {
    const record = JSON.parse(readFileNoFollow(file, { root: directory, maxBytes: RECORD_BYTES }));
    if (record?.version !== 1 || !MEMORY_ID.test(record.id) || filename(record.id) !== path.basename(file)
      || !validLine(record.claim, CLAIM_BYTES) || !validLine(record.trigger, TRIGGER_BYTES)
      || scanSecrets(`${record.claim}\n${record.trigger}`).length) return null;
    return record;
  } catch {
    return null;
  }
}

export function rememberPersonal({ workspace, home, claim, flags }) {
  const fail = (blockedReason, exitCode = 2) => ({ pass: false, exitCode, episodePath: null, learningId: null, blockedReason, scope: 'personal' });
  if (!validLine(claim, CLAIM_BYTES) || !validLine(flags.trigger, TRIGGER_BYTES)) {
    return fail(`Personal memory needs a one-line claim (up to ${CLAIM_BYTES} bytes) and --trigger (up to ${TRIGGER_BYTES} bytes)`);
  }
  if (flags.category || flags.tags) return fail('Personal memory uses --domain for grouping. --category and --tags apply to workspace episodes');
  const record = { version: 1, id: memoryId(flags.domain, flags.trigger), claim: claim.trim(), trigger: flags.trigger.trim() };
  if (scanSecrets(`${record.claim}\n${record.trigger}\n${flags.domain || ''}`).length) {
    return fail('Secret-shaped content blocked personal memory capture', 1);
  }
  try {
    const { base, directory } = location(workspace, home);
    const file = filename(record.id);
    const rel = path.join(PERSONAL_MEMORY_DIRECTORY, file);
    if (!assertNoSymlinkAncestors(base, rel)) return fail('Personal memory path is unsafe or symlinked', 1);
    const memoryPath = path.join(directory, file);
    const previous = personalMemoryFileState(base, file);
    if (previous !== 'absent' && !readMemory(memoryPath, directory)) return fail('Existing personal memory is unsafe, unreadable, or invalid', 1);
    if (!flags.dryRun && !writeFileContained(base, rel, JSON.stringify(record) + '\n', { mode: 0o600 })) {
      return fail('Could not write personal memory safely', 1);
    }
    return {
      pass: true, exitCode: 0, scope: 'personal', episodePath: null, learningId: record.id, memoryPath, blockedReason: null,
      ...(flags.dryRun ? { dryRun: true } : {}),
    };
  } catch (error) {
    return fail(error.message, 1);
  }
}

export function rankPersonalMemories({ workspace, home, query, limit, minScore }) {
  const { base, directory } = location(workspace, home);
  const queryTokens = [...new Set(tokenize(query))];
  if (!queryTokens.length) return [];
  const matches = [];
  for (const name of listPersonalMemoryFiles(base)) {
    const file = path.join(directory, name);
    const record = readMemory(file, directory);
    if (!record) continue;
    const tokens = new Set(tokenize(`${record.trigger} ${record.claim}`));
    const score = queryTokens.filter(token => tokens.has(token)).length / queryTokens.length;
    if (score === 0 || score < minScore) continue;
    matches.push({
      docid: record.id, path: file, title: inertLine(record.trigger), summary: inertLine(record.claim),
      scope: 'personal', kind: 'memory', authority: 'advisory', ranker: 'overlap', score,
    });
  }
  return matches.sort((a, b) => b.score - a.score || a.docid.localeCompare(b.docid)).slice(0, limit);
}

export function retirePersonal({ workspace, home, id, action, dryRun }) {
  const fail = (blockedReason, exitCode = 2) => ({ pass: false, exitCode, id, status: null, blockedReason, scope: 'personal' });
  if (action !== 'retire' || !MEMORY_ID.test(id)) return fail('Usage: ae learning retire <domain/trigger> --scope personal');
  try {
    const { base, directory } = location(workspace, home);
    const name = filename(id);
    const file = assertNoSymlinkAncestors(base, path.join(PERSONAL_MEMORY_DIRECTORY, name));
    if (!file || !readMemory(file, directory)) return fail('Personal memory does not exist or cannot be read safely', 1);
    if (!dryRun && !removePersonalMemoryFile(base, name)) return fail('Could not remove personal memory safely', 1);
    return { pass: true, exitCode: 0, scope: 'personal', id, status: 'retired', ...(dryRun ? { dryRun: true } : {}) };
  } catch (error) {
    return fail(error.message, 1);
  }
}
