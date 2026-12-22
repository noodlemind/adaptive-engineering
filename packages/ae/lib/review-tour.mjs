import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { DEFAULT_MAX_BYTES, assertNoSymlinkAncestors, canonicalPath, readFileNoFollow, writeFileContained } from './fs-safe.mjs';
import { checkoutRuntimeDir, ensureCheckoutRuntimeDir } from './project-layout.mjs';
import { packetCoversMandatoryReviewers, preparationIsCurrent, preparationMatchesPacket, reviewHash, stableJson, compareText, unavailableReviewDefinition } from './review-preparation.mjs';
const digest = value => createHash('sha256').update(value).digest('hex');
const ID = /^[a-f0-9]{64}$/;
const componentId = /^[a-z][a-z0-9-]{0,63}$/;
const fail = (message, tourStatus = 'stale') => Object.assign(new Error(`review tour: ${message}`), { code: 'E_USAGE', exit: 2, hint: 'ae help review', tourStatus });
const READING_ORDER_SHAPES = 'code-only {"code":[{"path":"<file>","line":<n>}]}; test-only {"tests":[{"path":"<file>","line":<n>}]}; code and tests {"code":[{"path":"<file>","line":<n>}],"tests":[{"path":"<file>","line":<n>}]}; per-entry test reference {"test":{"path":"<file>","line":<n>}}';

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 10000 || /[\0]/.test(value)) throw fail(`${label} requires bounded nonempty text`);
  return value.trim();
}
function list(value, label, minimum = 1) {
  if (!Array.isArray(value) || value.length < minimum || value.length > 128) throw fail(`${label} requires ${minimum}–128 entries`);
  return value;
}
function runtimeRoot(workspace, home, dryRun = false) {
  return dryRun ? checkoutRuntimeDir(workspace, { home }) : ensureCheckoutRuntimeDir(workspace, { home });
}
function workspaceRoot(workspace) {
  try { return canonicalPath(path.resolve(workspace)); }
  catch { return path.resolve(workspace); }
}
function homeRoot(home) {
  if (home == null || home === '') return home;
  try { return fs.existsSync(home) ? canonicalPath(home) : path.resolve(home); }
  catch { return path.resolve(home); }
}
function write(workspace, rel, content, home) {
  const root = ensureCheckoutRuntimeDir(workspace, { home });
  if (Buffer.byteLength(content) > 4 * 1024 * 1024 || !root || !writeFileContained(root, rel, content)) throw fail(`cannot publish ${rel}`);
}
function sourceRef(workspace, ref, files) {
  if (!ref || typeof ref.path !== 'string' || !ref.path || ref.path === '.' || /[\\\0\r\n]/.test(ref.path) || path.isAbsolute(ref.path) || path.win32.isAbsolute(ref.path) || path.posix.normalize(ref.path) !== ref.path || ref.path.split('/').includes('..') || ref.path.split('/').some(part => ['.git', '.harness'].includes(part.toLowerCase()))) throw fail('source path must name a regular product file');
  if (!assertNoSymlinkAncestors(workspace, ref.path)) throw fail(`source is absent, unsafe or unreadable: ${ref.path}`);
  if (!files.has(ref.path)) files.set(ref.path, readFileNoFollow(path.join(workspace, ref.path), { root: workspace, encoding: null, maxBytes: DEFAULT_MAX_BYTES }));
  const bytes = files.get(ref.path);
  if (bytes === null) throw fail(`source is absent, unsafe or unreadable: ${ref.path}`);
  const fileLevel = ref.line === undefined || ref.line === null;
  if (fileLevel) {
    if (ref.symbol !== undefined) throw fail(`source symbol requires a line: ${ref.path}`);
    return { path: ref.path, sha256: digest(bytes) };
  }
  if (bytes.includes(0)) throw fail(`source is absent, unsafe or unreadable: ${ref.path}`);
  let decoded;
  try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw fail(`source is not valid UTF-8: ${ref.path}`); }
  let lineCount = 0;
  if (decoded.length) { for (let i = decoded.indexOf('\n'); i !== -1; i = decoded.indexOf('\n', i + 1)) lineCount += 1; if (!decoded.endsWith('\n')) lineCount += 1; }
  const lines = decoded.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (!Number.isInteger(ref.line) || ref.line < 1 || !Number.isInteger(lineCount) || ref.line > lineCount) throw fail(`source line is invalid: ${ref.path}`);
  if (ref.symbol !== undefined && (!text(ref.symbol, 'symbol') || /[\r\n]/.test(ref.symbol) || !lines[ref.line - 1]?.includes(ref.symbol))) throw fail(`source symbol is absent at the named line: ${ref.path}:${ref.line}`);
  return { path: ref.path, line: ref.line, ...(ref.symbol === undefined ? {} : { symbol: ref.symbol }), sha256: digest(bytes) };
}

function readingOrderEntry(value, index, ids, capture) {
  if (!ids.has(value?.component)) throw fail('reading step must name a context component');
  const hasCode = Object.hasOwn(value, 'code');
  const hasTests = Object.hasOwn(value, 'tests');
  const hasTest = Object.hasOwn(value, 'test');
  const code = !hasCode ? [] : Array.isArray(value.code) ? value.code : null;
  const tests = !hasTests ? [] : Array.isArray(value.tests) ? value.tests : null;
  if (code && code.length > 128) throw fail(`readingOrder[${index}] code exceeds the 128-entry bound`);
  if (tests && tests.length > 128) throw fail(`readingOrder[${index}] tests exceeds the 128-entry bound`);
  const single = hasTest && value.test && typeof value.test === 'object' && !Array.isArray(value.test) ? value.test : null;
  const testRefs = [...(tests || []), ...(single ? [single] : [])];
  if (testRefs.length > 128) throw fail(`readingOrder[${index}] tests exceeds the 128-entry bound`);
  if ((hasCode && !code) || (hasTests && !tests) || (hasTest && !single) || (!code?.length && !testRefs.length)) {
    throw fail(`readingOrder[${index}] violates constraint reading-order-entry. Allowed shapes: ${READING_ORDER_SHAPES}`);
  }
  return { step: text(value.step, 'reading step'), component: value.component, code: code.map(capture), tests: testRefs.map(capture) };
}

function normalizeInput(workspace, packet, input) {
  if (!input || input.schema !== 1 || input.packet !== packet.id) throw fail('input must bind schema 1 and the exact review packet');
  const refs = new Map();
  const files = new Map();
  const capture = ref => { const value = sourceRef(workspace, ref, files); refs.set(value.path, { path: value.path, sha256: value.sha256 }); return value; };
  const reviewed = packet.scope.mode === 'selected-document-v1'
    ? packet.scope.files.filter(ref => ref.origin === 'product').map(ref => ref.path)
    : packet.scope.changedFiles;
  const required = new Set(reviewed);
  for (const ref of packet.preparation.refs) {
    if (ref.state === 'missing') required.delete(ref.path);
  }
  const components = list(input.context?.components, 'context.components').map(value => {
    if (typeof value?.id !== 'string' || !componentId.test(value.id) || !['changed', 'context'].includes(value.role)) throw fail('context component needs a unique id and changed/context role');
    return { id: value.id, label: text(value.label, 'component label'), role: value.role, source: capture(value.source) };
  });
  const ids = new Set(components.map(value => value.id));
  if (ids.size !== components.length || !components.some(value => value.role === 'changed')) throw fail('context requires unique components and a changed component');
  if (components.some(value => value.role === 'changed' && !required.has(value.source.path))) throw fail('changed component must reference a reviewed source');
  const edges = list(input.context?.edges, 'context.edges').map(value => {
    if (!ids.has(value?.from) || !ids.has(value?.to) || !['observed', 'inferred'].includes(value.kind)) throw fail('context edge must name existing components and observed/inferred evidence');
    return { from: value.from, to: value.to, claim: text(value.claim, 'edge claim'), kind: value.kind, evidence: list(value.evidence, 'edge evidence').map(capture) };
  });
  const readingOrder = list(input.readingOrder, 'readingOrder').map((value, index) => readingOrderEntry(value, index, ids, capture));
  const covered = new Set(readingOrder.flatMap(value => [...value.code, ...value.tests].map(ref => ref.path)));
  for (const file of required) if (!covered.has(file)) throw fail('reading order omits a changed source or test');
  const verification = list(input.verification, 'verification').map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('verification claim requires bounded nonempty text');
    return { claim: text(value.claim, 'verification claim'), refs: list(value.refs, 'verification refs').map(capture) };
  });
  return { input: { schema: 1, packet: packet.id, purpose: text(input.purpose, 'purpose'), before: text(input.before, 'before'), after: text(input.after, 'after'), context: { summary: text(input.context?.summary, 'context summary'), components, edges }, readingOrder, verification, risks: list(input.risks, 'risks', 0).map(value => text(value, 'risk')), questions: list(input.questions, 'questions', 0).map(value => text(value, 'review question')) }, sources: [...refs.values()].sort((a, b) => compareText(a.path, b.path)) };
}

function assertPacketCurrent({ workspace, packet, currentScope, plan, home, copilotHome }) {
  const { id, createdAt, ...value } = packet || {};
  if (!ID.test(id || '') || reviewHash(value) !== id) throw fail('review packet is tampered', 'stale');
  const unavailable = unavailableReviewDefinition(packet);
  if (unavailable) throw fail(unavailable);
  if (stableJson(currentScope) !== stableJson(packet.scope) || !preparationMatchesPacket(packet) || !preparationIsCurrent(workspace, packet.preparation, { plan, home, copilotHome }) || !packetCoversMandatoryReviewers(workspace, plan, packet)) throw fail('review packet or source scope is stale');
}

const markdownText = value => value.replace(/\\/g, '\\\\').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[`\[\]]/g, '\\$&');
const diagramLabel = value => value.replace(/["\r\n<>`|\\]/g, ' ').slice(0, 180);
const encodeHref = value => value.split('/').map(segment => encodeURIComponent(segment).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)).join('/');
function diagramOf(input) {
  const nodes = new Map(input.context.components.map((value, index) => [value.id, `N${index}`]));
  return ['flowchart TD', ...input.context.components.map(value => `  ${nodes.get(value.id)}["${diagramLabel(value.label)} (${value.role})"]`), ...input.context.edges.map(value => `  ${nodes.get(value.from)} -->|"${diagramLabel(value.claim)}${value.kind === 'inferred' ? ' (inferred)' : ''}"| ${nodes.get(value.to)}`)].join('\n');
}
function markdownOf(input, packet, markdownPath, diagram, workspace, recordRoot) {
  const link = ref => {
    const relative = path.relative(path.dirname(path.join(recordRoot, markdownPath)), path.join(workspace, ref.path));
    const href = path.isAbsolute(relative) ? pathToFileURL(path.join(workspace, ref.path)).href.replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`) : encodeHref(relative.replace(/\\/g, '/'));
    const label = ref.line ? `${markdownText(ref.path)}:${ref.line}${ref.symbol ? ` ${markdownText(ref.symbol)}` : ''}` : markdownText(ref.path);
    return `[${label}](${href}${ref.line ? `#L${ref.line}` : ''})`;
  };
  const lines = ['# Change review tour', '', markdownText(input.purpose), '', `Review packet: \`${packet.id}\`. Head: \`${packet.scope.head || 'captured source scope'}\`.`, '', '## Behavioral change', '', `Before: ${markdownText(input.before)}`, '', `After: ${markdownText(input.after)}`, '', '## Application context', '', markdownText(input.context.summary), '', 'Descriptive, source-linked interpretation; rendered edges are review judgments, not execution or formal proof.', '', '```mermaid', diagram, '```', ''];
  for (const component of input.context.components) lines.push(`- ${markdownText(component.label)} (${component.role}): ${link(component.source)}`);
  for (const edge of input.context.edges) lines.push(`- ${markdownText(edge.from)} → ${markdownText(edge.to)}: ${markdownText(edge.claim)} (${edge.kind}); ${edge.evidence.map(link).join(', ')}`);
  lines.push('', '## Reading order', '');
  input.readingOrder.forEach((value, index) => lines.push(`${index + 1}. ${markdownText(value.step)} Code: ${value.code.map(link).join(', ') || 'none in this step'}. Tests: ${value.tests.map(link).join(', ') || 'none in this step'}.`));
  lines.push('', '## Verification evidence', '', ...input.verification.map(value => `- ${markdownText(value.claim)} ${value.refs.map(link).join(', ')}`), '', '## Risks and assumptions', '', ...(input.risks.length ? input.risks.map(value => `- ${markdownText(value)}`) : ['No residual risks declared.']), '', '## Human review questions', '', ...(input.questions.length ? input.questions.map(value => `- ${markdownText(value)}`) : ['No open questions declared.']), '');
  return lines.join('\n');
}

export function createReviewTour({ workspace, home, packet, input, currentScope, plan, copilotHome, dryRun = false, scopeNow }) {
  workspace = workspaceRoot(workspace);
  home = homeRoot(home);
  const current = () => typeof scopeNow === 'function' ? scopeNow() : currentScope;
  const options = () => ({ workspace, packet, currentScope: current(), plan, home, copilotHome });
  assertPacketCurrent(options());
  const normalized = normalizeInput(workspace, packet, input);
  const diagram = diagramOf(normalized.input);
  assertPacketCurrent(options());
  if (stableJson(normalizeInput(workspace, packet, input).sources) !== stableJson(normalized.sources)) throw fail('source changed during rendering');
  const contentId = reviewHash({ packet: packet.id, ...normalized, diagram });
  const directory = `reviews/tours/${contentId}`;
  const markdownPath = `${directory}/tour.md`;
  const recordRoot = runtimeRoot(workspace, home, dryRun) || checkoutRuntimeDir(workspace, { home });
  const markdown = markdownOf(normalized.input, packet, markdownPath, diagram, workspace, recordRoot);
  const value = { schema: 1, packet: packet.id, scope: packet.scope, ...normalized, diagram, markdownPath, markdownSha256: digest(markdown) };
  const record = { ...value, id: reviewHash(value), recordedAt: new Date().toISOString() };
  const recordPath = `${directory}/record.json`;
  const serialized = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(serialized) > 1024 * 1024) throw fail('tour record exceeds the 1 MiB storage/read limit; narrow the tour');
  if (!dryRun) {
    assertPacketCurrent(options());
    if (stableJson(normalizeInput(workspace, packet, input).sources) !== stableJson(normalized.sources)) throw fail('source changed during rendering');
    write(workspace, markdownPath, markdown, home);
    write(workspace, recordPath, serialized, home);
    write(workspace, `reviews/tours/latest/${packet.id}.json`, `${JSON.stringify({ id: record.id, recordPath })}\n`, home);
  }
  return { ...record, recordPath, persisted: !dryRun };
}

export function validateReviewTour({ workspace, home, packet, currentScope, plan, copilotHome }) {
  workspace = workspaceRoot(workspace);
  home = homeRoot(home);
  let record = null;
  try {
    assertPacketCurrent({ workspace, packet, currentScope, plan, home, copilotHome });
    const pointerRel = `reviews/tours/latest/${packet.id}.json`;
    const runtime = checkoutRuntimeDir(workspace, { home });
    const pointerPath = path.join(runtime, pointerRel);
    if (!assertNoSymlinkAncestors(runtime, pointerRel)) throw fail('current tour pointer is invalid');
    try { fs.lstatSync(pointerPath); }
    catch (error) { throw fail('current tour is missing', error?.code === 'ENOENT' ? 'missing' : 'stale'); }
    const pointerBytes = readFileNoFollow(pointerPath, { root: runtime, maxBytes: 1024 * 1024 });
    if (pointerBytes === null) throw fail('current tour pointer is invalid');
    let pointer;
    try { pointer = JSON.parse(pointerBytes); } catch { throw fail('current tour pointer is invalid'); }
    if (!ID.test(pointer?.id || '') || !/^reviews\/tours\/[a-f0-9]{64}\/record\.json$/.test(pointer?.recordPath || '')) throw fail('current tour pointer is invalid');
    if (!assertNoSymlinkAncestors(runtime, pointer.recordPath)) throw fail('tour record is missing');
    const recordPath = path.join(runtime, pointer.recordPath);
    try { fs.lstatSync(recordPath); }
    catch { throw fail('tour record is missing'); }
    const recordBytes = readFileNoFollow(recordPath, { root: runtime, maxBytes: 1024 * 1024 });
    if (recordBytes === null) throw fail('tour record is unreadable');
    try { record = JSON.parse(recordBytes); } catch { throw fail('tour record is invalid'); }
    if (!record) throw fail('tour record is invalid');
    const { id, recordedAt, ...value } = record;
    if (record.schema !== 1 || id !== pointer.id || reviewHash(value) !== id || record.packet !== packet.id || stableJson(record.scope) !== stableJson(packet.scope)) throw fail('tour record is tampered or bound to another packet');
    const expectedDirectory = path.posix.dirname(pointer.recordPath);
    if (record.markdownPath !== `${expectedDirectory}/tour.md`) throw fail('tour artifact paths are invalid');
    const current = normalizeInput(workspace, packet, record.input);
    const diagram = diagramOf(current.input);
    if (stableJson(current.input) !== stableJson(record.input) || stableJson(current.sources) !== stableJson(record.sources) || diagram !== record.diagram) throw fail('tour context sources changed');
    if (path.posix.dirname(pointer.recordPath) !== `reviews/tours/${reviewHash({ packet: packet.id, ...current, diagram })}`) throw fail('tour record is tampered or bound to another packet');
    if (!assertNoSymlinkAncestors(runtime, record.markdownPath)) throw fail('tour artifact bytes changed or disappeared');
    const bytes = readFileNoFollow(path.join(runtime, record.markdownPath), { root: runtime, encoding: null, maxBytes: 4 * 1024 * 1024 });
    const rendered = markdownOf(current.input, packet, record.markdownPath, diagram, workspace, runtime);
    if (!bytes || digest(bytes) !== record.markdownSha256 || digest(rendered) !== record.markdownSha256) throw fail('tour artifact bytes changed or disappeared');
    return { pass: true, id, packet: packet.id, recordPath: pointer.recordPath, markdownPath: record.markdownPath, sources: record.sources, message: 'Current source-linked review tour' };
  } catch (error) { return { pass: false, id: record?.id || null, status: error.tourStatus || 'stale', message: error.message }; }
}

export function reviewTourStatus(options) {
  if (!options?.packet) return { status: 'missing' };
  const checked = validateReviewTour(options);
  if (checked.pass) return { status: 'current', id: checked.id, markdownPath: checked.markdownPath };
  return { status: checked.status || 'stale', message: checked.message };
}
