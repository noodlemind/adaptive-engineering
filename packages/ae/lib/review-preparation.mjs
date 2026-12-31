import { spawnGitSync } from '../corpus/hooks/lib/git-executable.mjs';
import fs from 'node:fs';
import { planHome } from './plan-authority.mjs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getCorpusRoot } from './assets.mjs';
import { externalPlansDir } from './project-layout.mjs';
import { harnessGlobalHome } from './paths.mjs';
import { parsePlanFrontmatter } from './plan-parse.mjs';
import { readFileNoFollow, assertNoSymlinkAncestors, canonicalPath } from './fs-safe.mjs';
import { readProductDiff, gitMetadataEnvironment } from '../corpus/hooks/lib/product-diff.mjs';
import { discoverCapabilities, resolveCapability } from './capability-catalog.mjs';
import { reviewImpact, impactDependents } from './review-impact.mjs';

export const CODE_REVIEWERS = Object.freeze(['architecture-strategist', 'security-sentinel', 'performance-oracle', 'code-simplicity-reviewer', 'pattern-recognition-specialist']);
export const REVIEW_BUDGET_CAP = 3;
export const FLOW_REVIEWER = 'spec-flow-analyzer';
const LANGUAGE_REVIEWERS = Object.freeze([
  ['java-reviewer', /\.java$/i],
  ['compounding-typescript-reviewer', /\.(?:[cm]?[jt]s|[jt]sx)$/i],
  ['python-reviewer', /\.py$/i],
  ['sql-reviewer', /\.sql$/i],
]);
export const LANGUAGE_REVIEWER_IDS = Object.freeze(LANGUAGE_REVIEWERS.map(([id]) => id));

function crossesBoundary(file) {
  return /\.sql$/i.test(file) || /(?:^|[\\/_.-])(?:auth|secrets?|passwords?|migrations?|schemas?|iam)(?:[\\/_.-]|$)/i.test(file);
}

// spec-flow-analyzer is the correctness perspective: it traces positive and negative flows through every
// code diff, so the cap never drops it. Simplicity fills a remaining slot on diffs of eight files or fewer.
export function reviewBudget(files) {
  const paths = [...new Set((files || []).map(file => String(file).replace(/\\/g, '/')).filter(Boolean))];
  const large = paths.length > 8;
  const selected = [FLOW_REVIEWER];
  if (paths.some(crossesBoundary) || large) selected.push('security-sentinel');
  if (large) selected.push('architecture-strategist');
  const languages = new Set();
  for (const file of paths) {
    for (const [id, pattern] of LANGUAGE_REVIEWERS) {
      if (pattern.test(file)) languages.add(id);
    }
  }
  if (languages.size === 1) {
    const [id] = languages;
    if (!selected.includes(id)) selected.push(id);
  }
  if (!large) selected.push('code-simplicity-reviewer');
  return selected.slice(0, REVIEW_BUDGET_CAP);
}
export const DOCUMENT_REVIEWERS = Object.freeze(['design', 'scope', 'coherence', 'feasibility']);
export const DOCUMENT_REVIEW_DEFINITIONS = Object.freeze(['skills/document-review/references/review-criteria.md', 'skills/code-review/references/findings-schema.md']);
export const reviewHash = value => createHash('sha256').update(stableJson(value)).digest('hex');
export function stableJson(value) {
  return JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
}
export const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function expandPatterns(value) {
  const patterns = [], tokens = [];
  let depth = 0, token = '';
  for (const char of value) {
    if (char === '{') depth++;
    if (char === '}') depth--;
    if (depth < 0) throw new Error('Unbalanced check glob');
    if (char === ',' && depth === 0) { tokens.push(token); token = ''; } else token += char;
  }
  if (depth !== 0) throw new Error('Unbalanced check glob');
  tokens.push(token);
  for (const part of tokens) {
    const brace = part.match(/\{([^{}]+)\}/);
    if (brace) for (const option of brace[1].split(',')) patterns.push(...expandPatterns(part.replace(brace[0], option)));
    else if (part.trim()) patterns.push(part.trim());
    if (patterns.length > 100) throw new Error('Check glob expansion exceeds 100 patterns');
  }
  return patterns;
}
function globRegex(glob) {
  let pattern = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; pattern += '(?:.*/)?'; } else pattern += '.*';
    } else if (c === '*') pattern += '[^/]*';
    else if (c === '?') pattern += '[^/]';
    else pattern += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(pattern + '$');
}
function source(root, rel, origin) {
  const full = path.join(root, rel);
  const bytes = readFileNoFollow(full, { root, encoding: null });
  let missing = false;
  try { fs.lstatSync(full); } catch (error) { missing = error.code === 'ENOENT' && Boolean(assertNoSymlinkAncestors(root, rel)); }
  return { origin, path: rel.replace(/\\/g, '/'), state: bytes === null ? (missing ? 'missing' : 'unreadable') : 'regular', sha256: bytes === null ? null : createHash('sha256').update(bytes).digest('hex') };
}

function installedSource(resource) {
  const bytes = readFileNoFollow(resource.path, { root: resource.root, encoding: null });
  return { origin: 'installed', path: resource.path, resourceId: resource.key, name: resource.id, format: resource.format, state: bytes === null ? 'unreadable' : 'regular', sha256: bytes === null ? null : createHash('sha256').update(bytes).digest('hex') };
}

function projectPlanLocation(workspace, file, { plan, home } = {}) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !/\.(?:md|hplan)$/.test(file) || /[\0\r\n]/.test(file)) return null;
  home = plan ? planHome(workspace, plan, home) : (home || harnessGlobalHome());
  const raw = path.resolve(file);
  if (path.isAbsolute(path.relative(home, raw))) return null;
  try {
    const canonicalHome = canonicalPath(home);
    const plans = externalPlansDir(workspace, { home });
    if (!assertNoSymlinkAncestors(home, path.relative(home, plans))) return null;
    let rawHome = canonicalHome;
    if (!raw.startsWith(canonicalHome + path.sep)) {
      rawHome = path.parse(raw).root;
      for (const part of path.relative(rawHome, path.dirname(raw)).split(path.sep)) {
        const prefix = canonicalPath(rawHome);
        if (prefix === canonicalHome) break;
        // An alias above home must not enter the store and then loop back to home.
        if (prefix.startsWith(canonicalHome + path.sep)) return null;
        rawHome = path.join(rawHome, part);
      }
      if (canonicalPath(rawHome) !== canonicalHome) return null;
    }
    if (!assertNoSymlinkAncestors(rawHome, path.relative(rawHome, raw))) return null;
    const root = canonicalPath(plans);
    const full = canonicalPath(raw);
    const rel = path.relative(root, full);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
    return { root: canonicalHome, rel: path.relative(canonicalHome, full), full };
  } catch { return null; }
}

/** Rederive the selected project's store rather than trusting a root in a packet. */
export function readReviewFile(workspace, ref, options = {}) {
  if (ref?.origin === 'project-plan') {
    const location = projectPlanLocation(workspace, ref.path, options);
    return location ? readFileNoFollow(location.full, { ...options, root: location.root }) : null;
  }
  if (!['product', 'corpus'].includes(ref?.origin) || typeof ref.path !== 'string' || path.isAbsolute(ref.path) || path.win32.isAbsolute(ref.path)) return null;
  const root = ref.origin === 'corpus' ? getCorpusRoot() : workspace;
  return readFileNoFollow(path.join(root, ref.path), { ...options, root });
}

function currentSource(workspace, ref, options = {}) {
  if (ref.origin === 'installed') {
    const resource = resolveCapability({ ...options, workspace, kind: 'agent', id: ref.name });
    return resource && resource.key === ref.resourceId && resource.path === ref.path && resource.format === ref.format && resource.invocable !== false
      ? installedSource(resource) : { ...ref, state: 'unavailable', sha256: null };
  }
  if (ref.origin === 'project-plan') {
    const location = projectPlanLocation(workspace, ref.path, options);
    return location ? { ...source(location.root, location.rel, ref.origin), path: ref.path } : { ...ref, state: 'unreadable', sha256: null };
  }
  return source(ref.origin === 'corpus' ? getCorpusRoot() : workspace, ref.path, ref.origin);
}

function selectedSource(workspace, file, kind, plan, requireSafeAncestors = false, home) {
  const full = path.resolve(workspace, file), rel = path.relative(workspace, full).replace(/\\/g, '/');
  if (rel && rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)) {
    if (requireSafeAncestors && !assertNoSymlinkAncestors(workspace, rel)) throw new Error('Selected document path has unsafe symlink ancestors');
    return source(workspace, rel, 'product');
  }
  if (kind === 'document') {
    const location = projectPlanLocation(workspace, full, { plan, home });
    if (location) {
      const ref = { ...source(location.root, location.rel, location.origin || 'project-plan'), path: full.replace(/\\/g, '/') };
      if (ref.sha256) return ref;
    }
  }
  throw new Error('Review files must be inside the workspace or readable plans in the current project store for document reviews');
}

export function selectedDocumentSources(workspace, files, { home } = {}) {
  if (!Array.isArray(files) || !files.length) throw new Error('Selected document review requires a nonempty file list');
  const refs = new Map();
  for (const file of files) {
    if (typeof file !== 'string' || !file || /[\0\r\n]/.test(file) || (path.win32.isAbsolute(file) && !path.isAbsolute(file))) throw new Error(`Invalid selected document path: ${file}`);
    let ref;
    try { ref = selectedSource(workspace, file.replace(/\\/g, '/'), 'document', undefined, true, home); }
    catch (error) { throw new Error(`Selected document ${file}: ${error.message}`); }
    if (ref.state !== 'regular' || !ref.sha256) throw new Error(`Selected document ${file} is ${ref.state}; require a readable regular source within the source hash limit`);
    refs.set(`${ref.origin}:${ref.path}`, ref);
  }
  return [...refs.values()].sort((a, b) => compareText(a.origin, b.origin) || compareText(a.path, b.path));
}

export function refreshDocumentSources(workspace, refs, options = {}) {
  return refs.map(ref => ref.origin === 'product' && !assertNoSymlinkAncestors(workspace, ref.path)
    ? { ...ref, state: 'unreadable', sha256: null }
    : currentSource(workspace, ref, options));
}

export function discoverReviewChecks(workspace, files) {
  const corpus = getCorpusRoot(), checks = [], failures = [];
  for (const [root, dir, origin] of [[corpus, 'skills/code-review/references/checks', 'corpus'], [workspace, '.github/checks', 'product']]) {
    if (!assertNoSymlinkAncestors(root, dir)) { failures.push(`${origin} check directory is unsafe`); continue; }
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir)); } catch (error) { if (error.code !== 'ENOENT') failures.push(`${origin} checks unreadable`); continue; }
    for (const file of entries.filter(f => f.endsWith('.md')).sort(compareText)) {
      const ref = source(root, `${dir}/${file}`, origin);
      const text = readFileNoFollow(path.join(root, ref.path), { root, maxBytes: 1024 * 1024 });
      try {
        if (text === null) throw new Error('Missing, unsafe or oversized check');
        if (file.toLowerCase() === 'readme.md' && !/^---\r?\n/.test(text)) continue;
        const fm = parsePlanFrontmatter(text);
        if (typeof fm.name !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(fm.name)) throw new Error('Check needs a valid name');
        if (fm.globs !== undefined && typeof fm.globs !== 'string' && !(Array.isArray(fm.globs) && fm.globs.every(g => typeof g === 'string'))) throw new Error('Check globs must be strings');
        const patterns = fm.globs === undefined ? [] : (Array.isArray(fm.globs) ? fm.globs : [fm.globs]).flatMap(expandPatterns).map(globRegex);
        const mapped = files.map(f => f.replace(/^packages\/(?:ae|harness)\/corpus\/(agents|skills|instructions)\//, '.github/$1/'));
        const matched = patterns.length === 0 || mapped.some(f => patterns.some(pattern => pattern.test(f)));
        checks.push({ name: fm.name, ref, globs: fm.globs ?? null, matched, severityDefault: fm['severity-default'] || 'P2' });
      } catch (error) { failures.push(`${origin}:${ref.path}: ${error.message}`); checks.push({ name: null, ref, matched: false, invalid: true }); }
    }
  }
  const ids = checks.filter(c => c.matched).map(c => c.name);
  if (ids.length !== new Set(ids).size) failures.push('Duplicate applicable review check names');
  return { checks, failures };
}

export function reviewPreparation({ workspace, scope, plan, kind, reviewers, files, maxBytes = 16384, home, copilotHome }) {
  const corpus = getCorpusRoot();
  const selectedDocument = scope.mode === 'selected-document-v1';
  const resolvedHome = plan ? planHome(workspace, plan, home) : home;
  const selectedRefs = new Map(selectedDocument ? scope.files.map(ref => [ref.path, ref]) : (files?.length ? files : scope.changedFiles).map(file => {
    const ref = selectedSource(workspace, file, kind, plan, false, resolvedHome);
    return [ref.path, ref];
  }));
  const selected = [...selectedRefs.keys()].sort(compareText);
  const covered = selectedDocument ? scope.files.map(ref => ref.path) : [...new Set([...scope.changedFiles, ...selected])].sort(compareText);
  const discovery = kind === 'code' ? discoverReviewChecks(workspace, covered) : { checks: [], failures: [] };
  const declaredRequired = [...new Set(plan?.fm.reviews?.required || [])].sort(compareText);
  const selectedReviewers = kind === 'document' ? DOCUMENT_REVIEWERS : reviewBudget(covered);
  const required = [...new Set([...selectedReviewers, ...declaredRequired.filter(r => r !== 'code-review'), ...reviewers, ...discovery.checks.filter(c => c.matched).map(c => c.name)])].sort(compareText);
  if (required.some(id => typeof id !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id))) throw new Error('Invalid required review IDs');
  const perspectives = kind === 'document' ? DOCUMENT_REVIEWERS : [...new Set([...selectedReviewers, ...reviewers, ...declaredRequired.filter(id => id !== 'code-review')])];
  const reserved = kind === 'document' ? perspectives : [...new Set([...CODE_REVIEWERS, ...LANGUAGE_REVIEWERS.map(([id]) => id), ...perspectives])];
  const collisions = discovery.checks.filter(c => c.matched && reserved.includes(c.name)).map(c => `Review check name collides with a required perspective: ${c.name}`);
  const catalogOptions = { workspace, home: resolvedHome, copilotHome };
  const catalog = kind === 'code' ? discoverCapabilities({ ...catalogOptions, limit: 1 }) : null;
  const adaptive = Boolean(catalog?.configured);
  const providers = [], acquisitionPrerequisites = [];
  const sources = kind === 'document' ? [source(corpus, DOCUMENT_REVIEW_DEFINITIONS[0], 'corpus')] : [];
  if (adaptive) {
    for (const perspective of required) {
      // A check is a criterion assigned to a specialist, rather than a new agent role.
      const criterion = discovery.checks.some(check => check.matched && check.name === perspective);
      const resource = resolveCapability({ ...catalogOptions, kind: 'agent', id: perspective })
        || (criterion ? resolveCapability({ ...catalogOptions, kind: 'agent', id: 'code-simplicity-reviewer' }) : null);
      if (!resource || resource.invocable === false) {
        acquisitionPrerequisites.push({ perspective, kind: 'agent', workflow: 'create-primitive', state: resource ? 'activation-unavailable' : 'missing-provider', action: 'Acquire or activate an independently invocable specialist, then prepare a new packet' });
        continue;
      }
      providers.push({ perspective, name: resource.id, resourceId: resource.key, path: resource.path, format: resource.format, digest: resource.digest, ...(resource.sourceDigest ? { sourceDigest: resource.sourceDigest } : {}), activation: resource.activation, nativeQualification: resource.nativeQualification });
      const ref = installedSource(resource);
      if (!sources.some(value => value.resourceId === ref.resourceId)) sources.push(ref);
    }
  } else if (kind === 'code') sources.push(...perspectives.map(id => source(corpus, `agents/${id}.agent.md`, 'corpus')));
  if (!adaptive) sources.push(source(corpus, DOCUMENT_REVIEW_DEFINITIONS[1], 'corpus'));
  const failures = [...discovery.failures, ...collisions, ...sources.filter(s => !s.sha256).map(s => `Review definition unavailable: ${s.path}`), ...acquisitionPrerequisites.map(value => `Independent review provider unavailable for ${value.perspective}; follow create-primitive` )];
  const impact = kind === 'code' ? reviewImpact({ workspace, home: resolvedHome, files: covered }) : null;
  const refs = selectedDocument ? scope.files : covered.map(file => selectedRefs.get(file) || source(workspace, file, 'product'));
  const diff = selectedDocument ? null : readProductDiff(workspace, { base: scope.base || 'HEAD', planPath: plan?.path });
  const branchResult = spawnGitSync(['branch', '--show-current'], { cwd: workspace, encoding: 'utf8', timeout: 4000, env: gitMetadataEnvironment() });
  const budget = Math.max(1024, Math.min(maxBytes, 131072));
  const included = [], omitted = [];
  let bytes = 0;
  for (const ref of refs) {
    if (!selected.includes(ref.path)) { omitted.push({ ...ref, reason: 'not selected for excerpts; remains in the review scope' }); continue; }
    const text = readReviewFile(workspace, ref, { maxBytes: 1024 * 1024, plan, home: catalogOptions.home });
    const remaining = budget - bytes;
    if (text === null || remaining < 256) { omitted.push({ ...ref, reason: text === null ? 'deleted, unsafe, binary or over read limit' : 'packet byte budget' }); continue; }
    const excerpt = Buffer.from(text).subarray(0, Math.min(remaining, 4096)).toString('utf8');
    bytes += Buffer.byteLength(excerpt);
    included.push({ ...ref, excerpt, truncated: Buffer.byteLength(text) > Buffer.byteLength(excerpt) });
  }
  return { declaredRequired, required, ...(adaptive ? { adaptive: { schema: 1, policyRevision: catalog.policyRevision, independentReview: true } } : {}), preparation: { kind, ...(adaptive ? { catalog: { policyRevision: catalog.policyRevision }, providers, acquisitionPrerequisites, findingsSchema: 'review-findings-v1' } : {}), ...(impact ? { impact } : {}), branch: branchResult.status === 0 ? branchResult.stdout.trim() : null, checks: discovery.checks, sources, refs, files: included, omitted, diff: diff === null ? null : Buffer.from(diff).subarray(0, budget).toString('utf8'), diffTruncated: selectedDocument ? false : diff === null || Buffer.byteLength(diff) > budget, coverage: { totalFiles: covered.length, includedFiles: included.length, omittedFiles: omitted.length, byteBudget: budget, excerptBytes: bytes }, failures, provenance: 'Host invocation identity unknown; declarations and same-context perspectives are not independent evidence' } };
}

export function unavailableReviewDefinition(packet) {
  const sources = packet?.preparation?.sources;
  if (!Array.isArray(sources)) return null;
  const missing = sources.find(source => source && typeof source.path === 'string' && (source.state === 'missing' || source.sha256 == null));
  return missing ? `Review definition unavailable: ${missing.path}` : null;
}

function expectedCorpusDefinitions(packet) {
  if (packet?.kind === 'document') return [...DOCUMENT_REVIEW_DEFINITIONS];
  if (packet?.preparation?.catalog) return [];
  const matched = new Set((packet?.preparation?.checks || []).filter(check => check?.matched && typeof check.name === 'string').map(check => check.name));
  const agents = [...new Set((packet?.required || []).filter(id => typeof id === 'string' && id !== 'code-review' && !matched.has(id)))].map(id => `agents/${id}.agent.md`);
  return [...agents, DOCUMENT_REVIEW_DEFINITIONS[1]];
}

function preparationSourceShape(source) {
  return Boolean(source && typeof source.path === 'string' && source.path.length > 0 && ['corpus', 'installed'].includes(source.origin) && (
    (source.state === 'regular' && typeof source.sha256 === 'string' && /^[a-f0-9]{64}$/.test(source.sha256))
    || (source.state === 'missing' && source.sha256 === null)
  ));
}

function preparationCheckPath(origin, rel) {
  if (typeof rel !== 'string' || !rel || /[\\\0\r\n]/.test(rel) || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return false;
  if (rel.split('/').includes('..') || path.posix.normalize(rel) !== rel) return false;
  if (origin === 'corpus') return /^skills\/code-review\/references\/checks\/[^/]+\.md$/.test(rel);
  if (origin === 'product') return /^\.github\/checks\/[^/]+\.md$/.test(rel);
  return false;
}

function preparationCheckRefShape(ref) {
  return Boolean(ref && typeof ref === 'object' && !Array.isArray(ref) && preparationCheckPath(ref.origin, ref.path) && (
    (ref.state === 'regular' && typeof ref.sha256 === 'string' && /^[a-f0-9]{64}$/.test(ref.sha256))
    || ((ref.state === 'missing' || ref.state === 'unreadable') && ref.sha256 === null)
  ));
}

function preparationCheckShape(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check) || !preparationCheckRefShape(check.ref)) return false;
  if (check.invalid === true) return check.name === null && check.matched === false;
  return typeof check.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(check.name) && typeof check.matched === 'boolean' && check.ref.state === 'regular';
}

export function preparationMatchesPacket(packet) {
  const preparation = packet?.preparation;
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
  if (!preparation || typeof preparation !== 'object' || Array.isArray(preparation)) return false;
  if (preparation.kind !== packet.kind || (packet.kind !== 'code' && packet.kind !== 'document')) return false;
  if (packet.kind !== 'code' && (packet.adaptive || preparation.catalog)) return false;
  if (!Array.isArray(packet.required) || !Array.isArray(preparation.sources) || !Array.isArray(preparation.refs) || !Array.isArray(preparation.checks)) return false;
  const scoped = packet.scope?.mode === 'selected-document-v1' ? packet.scope.files : packet.scope?.changedFiles;
  if (!Array.isArray(scoped)) return false;
  if (scoped.some(value => {
    const file = typeof value === 'string' ? value : value?.path;
    return typeof file !== 'string' || !preparation.refs.some(ref => ref?.path === file && (packet.kind !== 'code' || packet.scope?.mode === 'selected-document-v1' || ref.origin === 'product'));
  })) return false;
  const capturedDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const capturedRegular = ref => ref.state === 'regular' && capturedDigest(ref.sha256);
  const capturedMissing = ref => ref.state === 'missing' && ref.sha256 === null;
  if (packet.kind === 'code' && packet.scope?.mode !== 'selected-document-v1') {
    const scopedPaths = new Set(scoped.map(value => typeof value === 'string' ? value : value?.path).filter(file => typeof file === 'string' && file));
    const seen = new Set();
    const canonicalProductPath = value => typeof value === 'string' && value.length > 0 && !/[\\\0\r\n]/.test(value)
      && !path.posix.isAbsolute(value) && !path.win32.isAbsolute(value) && value !== '.'
      && !value.split('/').includes('..') && path.posix.normalize(value) === value
      && !value.split('/').some(part => part.toLowerCase() === '.git' || part.toLowerCase() === '.harness');
    if (preparation.refs.some(ref => {
      if (!ref || ref.origin !== 'product' || !canonicalProductPath(ref.path) || seen.has(ref.path)) return true;
      seen.add(ref.path);
      if (scopedPaths.has(ref.path)) return !capturedRegular(ref) && !capturedMissing(ref);
      return !capturedRegular(ref);
    })) return false;
  }
  if (packet.kind === 'document' && packet.scope?.mode !== 'selected-document-v1') {
    if (preparation.refs.some(ref => !ref || typeof ref.path !== 'string' || !ref.path
      || !['product', 'project-plan'].includes(ref.origin)
      || (!capturedRegular(ref) && !(ref.origin === 'product' && capturedMissing(ref))))) return false;
  }
  if (preparation.sources.some(source => !preparationSourceShape(source))) return false;
  const seenChecks = new Set();
  if (preparation.checks.some(check => {
    if (!preparationCheckShape(check)) return true;
    const key = `${check.ref.origin}:${check.ref.path}`;
    if (seenChecks.has(key)) return true;
    seenChecks.add(key);
    return false;
  })) return false;
  if (expectedCorpusDefinitions(packet).some(expected => !preparation.sources.some(source => source?.origin === 'corpus' && source.path === expected))) return false;
  if (Boolean(packet.adaptive) !== Boolean(preparation.catalog)) return false;
  if (preparation.catalog) {
    if (!packet.adaptive || packet.adaptive.independentReview !== true || packet.adaptive.policyRevision !== preparation.catalog.policyRevision) return false;
    if (!Array.isArray(preparation.providers)) return false;
    if (preparation.providers.some(provider => !provider || typeof provider !== 'object' || Array.isArray(provider) || !preparation.sources.some(source => source?.resourceId === provider.resourceId))) return false;
  } else if (!preparation.sources.length) return false;
  if (preparation.impact !== undefined && preparation.impact !== null && !impactShapeValid(preparation.impact)) return false;
  return true;
}

function impactShapeValid(impact) {
  if (!impact || typeof impact !== 'object' || Array.isArray(impact)) return false;
  if (impact.seeds !== undefined && !Array.isArray(impact.seeds)) return false;
  for (const seed of impact.seeds || []) {
    if (!seed || typeof seed !== 'object' || Array.isArray(seed)) return false;
    if (seed.dependents !== undefined && !Array.isArray(seed.dependents)) return false;
    for (const dependent of seed.dependents || []) {
      if (!dependent || typeof dependent !== 'object' || Array.isArray(dependent) || typeof dependent.file !== 'string' || !dependent.file || typeof dependent.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(dependent.sha256)) return false;
    }
  }
  return true;
}

function preparationCodeRefsCanonical(workspace, packet, { allowMissing = false } = {}) {
  if (packet?.kind !== 'code' && packet?.preparation?.kind !== 'code') return true;
  const refs = packet?.preparation?.refs;
  if (!Array.isArray(refs)) return false;
  return !refs.some(ref => {
    if (ref?.origin !== 'product' || typeof ref.path !== 'string') return true;
    if (!assertNoSymlinkAncestors(workspace, ref.path)) return true;
    if (ref.state !== 'regular') return false;
    const full = path.join(workspace, ref.path);
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!stat) {
      const missingAllowed = typeof allowMissing === 'function' ? allowMissing(ref) : allowMissing;
      if (!missingAllowed) return true;
      const relative = ref.path.replace(/\\/g, '/');
      return !relative || path.posix.isAbsolute(relative) || path.win32.isAbsolute(ref.path) || relative.split('/').includes('..') || path.posix.normalize(relative) !== relative;
    }
    if (stat.isSymbolicLink()) return true;
    try {
      const relative = path.relative(canonicalPath(workspace), canonicalPath(full)).split(path.sep).join('/');
      return relative !== ref.path;
    } catch { return true; }
  });
}

export function preparationRefsCurrent(workspace, packet, options = {}) {
  const refs = packet?.preparation?.refs;
  if (!Array.isArray(refs)) return false;
  const rehash = Array.isArray(options.rehashPaths) ? new Set(options.rehashPaths) : null;
  if (!preparationCodeRefsCanonical(workspace, packet, { allowMissing: options.rehash === false ? true : rehash ? ref => !rehash.has(ref.path) : false })) return false;
  if (options.rehash === false) return true;
  const home = options.plan ? planHome(workspace, options.plan, options.home) : options.home;
  const resolved = { ...options, workspace, home };
  try {
    return refs.every(ref => {
      if (!ref || typeof ref.path !== 'string' || !ref.path) return false;
      if (rehash && !rehash.has(ref.path)) return true;
      const current = currentSource(workspace, ref, resolved);
      return current.hashPolicy === ref.hashPolicy && current.sha256 === ref.sha256 && current.state === ref.state
        && (ref.sha256 !== null || (ref.state === 'missing' && current.state === 'missing'));
    });
  } catch {
    return false;
  }
}

export function preparationIsCurrent(workspace, preparation, options = {}) {
  if (!preparation || typeof preparation !== 'object' || Array.isArray(preparation)) return false;
  if (preparation.kind !== 'code' && preparation.kind !== 'document') return false;
  if (!Array.isArray(preparation.sources) || !Array.isArray(preparation.refs) || !Array.isArray(preparation.checks)) return false;
  if (preparation.sources.some(source => !source || typeof source.path !== 'string' || !source.path) || preparation.refs.some(ref => !ref || typeof ref.path !== 'string' || !ref.path) || preparation.checks.some(check => !preparationCheckShape(check))) return false;
  const home = options.plan ? planHome(workspace, options.plan, options.home) : options.home;
  const resolved = { ...options, workspace, home };
  try {
    if (preparation.catalog) {
      if (!Array.isArray(preparation.providers)) return false;
      const catalog = discoverCapabilities({ ...resolved, limit: 1 });
      if (!catalog.configured || catalog.policyRevision !== preparation.catalog.policyRevision) return false;
      for (const provider of preparation.providers) {
        if (!provider || typeof provider !== 'object' || Array.isArray(provider)) return false;
        const resource = resolveCapability({ ...resolved, kind: 'agent', id: provider.perspective })
          || (preparation.checks.some(check => check.matched && check.name === provider.perspective) ? resolveCapability({ ...resolved, kind: 'agent', id: 'code-simplicity-reviewer' }) : null);
        if (!resource || resource.invocable === false || resource.key !== provider.resourceId || resource.path !== provider.path || resource.digest !== provider.digest || resource.format !== provider.format) return false;
      }
    }
    if (preparation.kind !== 'document' && preparation.refs.some(ref => ref.origin === 'project-plan')) return false;
    if (preparation.impact !== undefined && preparation.impact !== null) {
      if (!impactShapeValid(preparation.impact)) return false;
      if (!impactDependents(preparation.impact).every(row => source(workspace, row.file, 'product').sha256 === row.sha256)) return false;
    }
    if (preparation.kind === 'code') {
      const discovery = discoverReviewChecks(workspace, preparation.refs.map(ref => ref.path));
      if (stableJson(discovery.checks) !== stableJson(preparation.checks)) return false;
      if (preparation.refs.some(ref => {
        if (ref?.origin !== 'product' || typeof ref.path !== 'string') return true;
        if (!assertNoSymlinkAncestors(workspace, ref.path)) return true;
        if (ref.state !== 'regular') return false;
        try {
          const relative = path.relative(canonicalPath(workspace), canonicalPath(path.join(workspace, ref.path))).split(path.sep).join('/');
          return relative !== ref.path;
        } catch { return true; }
      })) return false;
    }
    return [...preparation.sources, ...preparation.checks.map(c => c.ref), ...preparation.refs].every(ref => {
      const current = currentSource(workspace, ref, resolved);
      return current.hashPolicy === ref.hashPolicy && current.sha256 === ref.sha256 && current.state === ref.state && (ref.sha256 !== null || (ref.state === 'missing' && current.state === 'missing'));
    });
  } catch {
    return false;
  }
}

export function packetCoversMandatoryReviewers(workspace, plan, packet, { live = true } = {}) {
  if (!packet || !Array.isArray(packet.required) || (packet.kind !== 'code' && packet.kind !== 'document')) return false;
  if (packet.kind === 'document' && packet.scope?.files !== undefined && !Array.isArray(packet.scope.files)) return false;
  const covered = packet.kind === 'document'
    ? (packet.scope?.files || []).map(ref => typeof ref === 'string' ? ref : ref?.path).filter(file => typeof file === 'string' && file)
    : Array.isArray(packet.preparation?.refs)
      ? packet.preparation.refs.map(ref => ref?.path).filter(file => typeof file === 'string' && file)
      : null;
  if (!Array.isArray(covered) || (packet.kind === 'code' && !covered.length && (packet.scope?.changedFiles || []).length)) return false;
  const selectedReviewers = packet.kind === 'document' ? DOCUMENT_REVIEWERS : reviewBudget(covered);
  const declaredRequired = [...new Set(plan?.fm.reviews?.required || [])].filter(id => id !== 'code-review');
  let matched = [];
  if (packet.kind === 'code') {
    if (live) {
      const discovery = discoverReviewChecks(workspace, covered);
      if (discovery.failures.some(failure => failure === 'corpus checks unreadable' || failure === 'product checks unreadable' || failure === 'corpus check directory is unsafe' || failure === 'product check directory is unsafe')) return false;
      matched = discovery.checks.filter(check => check.matched).map(check => check.name);
    } else {
      matched = (Array.isArray(packet.preparation?.checks) ? packet.preparation.checks : []).filter(check => check?.matched && typeof check.name === 'string').map(check => check.name);
    }
  }
  return [...new Set([...selectedReviewers, ...declaredRequired, ...matched])].every(id => packet.required.includes(id));
}

function reviewCoveredPaths(packet) {
  if (packet?.kind === 'document') return (packet.scope?.files || []).map(ref => typeof ref === 'string' ? ref : ref?.path).filter(file => typeof file === 'string' && file);
  if (!Array.isArray(packet?.preparation?.refs)) return null;
  return packet.preparation.refs.map(ref => ref?.path).filter(file => typeof file === 'string' && file);
}

function reservedReviewPerspectives(plan, packet, covered) {
  const selectedReviewers = packet?.kind === 'document' ? DOCUMENT_REVIEWERS : reviewBudget(covered);
  const declaredRequired = [...new Set(plan?.fm.reviews?.required || packet?.declaredRequired || [])].filter(id => id !== 'code-review');
  return [...new Set([...(packet?.kind === 'document' ? selectedReviewers : [...CODE_REVIEWERS, ...LANGUAGE_REVIEWER_IDS, ...selectedReviewers]), ...declaredRequired])];
}

export function liveReviewCheckFailures(workspace, plan, packet) {
  if (packet?.kind !== 'code') return [];
  const covered = reviewCoveredPaths(packet);
  if (!Array.isArray(covered)) return ['Review check discovery is unavailable'];
  const discovery = discoverReviewChecks(workspace, covered);
  const reserved = reservedReviewPerspectives(plan, packet, covered);
  const collisions = discovery.checks.filter(check => check.matched && reserved.includes(check.name)).map(check => `Review check name collides with a required perspective: ${check.name}`);
  return [...discovery.failures, ...collisions];
}

function checkOriginUnavailable(failures, origin) {
  return Array.isArray(failures) && failures.some(failure => failure === `${origin} checks unreadable` || failure === `${origin} check directory is unsafe`);
}

export function preparationChecksCurrent(workspace, packet, options = {}) {
  if (packet?.kind !== 'code') return true;
  const checks = packet?.preparation?.checks;
  if (!Array.isArray(checks)) return false;
  const covered = reviewCoveredPaths(packet);
  if (!Array.isArray(covered)) return false;
  const discovery = discoverReviewChecks(workspace, covered);
  try {
    return checks.every(check => {
      const ref = check?.ref;
      if (!preparationCheckShape(check)) return false;
      if (checkOriginUnavailable(discovery.failures, ref.origin)) return true;
      const live = discovery.checks.find(item => item?.ref?.origin === ref.origin && item?.ref?.path === ref.path);
      if (!live) return false;
      if (live.ref?.state === 'unreadable') return true;
      return stableJson(live) === stableJson(check);
    });
  } catch {
    return false;
  }
}

export function packetHasOpenCheckDiagnostics(workspace, plan, packet, { live = true } = {}) {
  if (packet?.kind !== 'code') return false;
  const failures = packet?.preparation?.failures;
  if (Array.isArray(failures) && failures.length) return true;
  const checks = Array.isArray(packet?.preparation?.checks) ? packet.preparation.checks : [];
  if (checks.some(check => check?.invalid === true)) return true;
  const matched = checks.filter(check => check?.matched && typeof check.name === 'string').map(check => check.name);
  if (matched.length !== new Set(matched).size) return true;
  const covered = reviewCoveredPaths(packet);
  if (Array.isArray(covered) && matched.some(name => reservedReviewPerspectives(plan, packet, covered).includes(name))) return true;
  return Boolean(live && liveReviewCheckFailures(workspace, plan, packet).length);
}
