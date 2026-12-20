import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { activatedSkillFromPayload, filesystemPath, hasParentTraversal, normalizeToolPayload, SKILL_READ_TOOLS, toolMutationSucceeded } from './tool-payload.mjs';

const MAX_SKILL_BYTES = 128 * 1024;
const localHome = fileURLToPath(new URL('../..', import.meta.url));
const packaged = path.basename(path.resolve(localHome)) === 'corpus' && fs.existsSync(path.resolve(localHome, '../bin/ae.mjs'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function sourceIdentity(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || hasParentTraversal(value) || /[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const full = path.resolve(value), root = path.parse(full).root;
    let current = root;
    const parts = path.relative(root, full).split(path.sep).filter(Boolean);
    for (let index = 0; index <= parts.length; index++) {
      if (index) current = path.join(current, parts[index - 1]);
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (index < parts.length ? !stat.isDirectory() : !stat.isFile())) return null;
    }
    return fs.realpathSync.native(full);
  } catch { return null; }
}

/** Canonical spelling may expand a Windows short path; redirects never establish identity. */
export function sameSkillSourcePath(left, right) {
  const first = sourceIdentity(left), second = sourceIdentity(right);
  return first !== null && second !== null && (process.platform === 'win32' ? first.toLowerCase() === second.toLowerCase() : first === second);
}
const samePath = sameSkillSourcePath;

function homes(copilotHome) {
  const xdg = process.env.XDG_CONFIG_HOME && path.join(process.env.XDG_CONFIG_HOME, 'copilot');
  const selected = copilotHome || process.env.COPILOT_HOME || (!packaged ? localHome : xdg && fs.existsSync(xdg) ? xdg : path.join(os.homedir(), '.copilot'));
  return [...new Set([path.resolve(selected), ...(packaged ? [localHome] : [])])];
}

function skillSource(root, skill) {
  try {
    const base = fs.realpathSync.native(root);
    let full = base;
    for (const part of [skill, 'SKILL.md']) {
      full = path.join(full, part);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink() || (part === 'SKILL.md' ? !stat.isFile() || stat.size > MAX_SKILL_BYTES : !stat.isDirectory())) return null;
    }
    const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_SKILL_BYTES) return null;
      const bytes = fs.readFileSync(fd);
      if (bytes.length > MAX_SKILL_BYTES || !bytes.toString('utf8').trim()) return null;
      return { path: full, sha256: digest(bytes), text: bytes.toString('utf8') };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function selectedSources(skill, copilotHome, additionalSources = []) {
  const additional = additionalSources.filter(source => typeof source === 'string' && path.isAbsolute(source))
    .map(source => ({ root: path.dirname(path.dirname(path.dirname(source))), source: skillSource(path.dirname(path.dirname(source)), skill) }))
    .filter(item => item.source && additionalSources.some(source => samePath(source, item.source.path)));
  if (process.env.AE_SKILLS_HOME) {
    const skillsRoot = path.resolve(process.env.AE_SKILLS_HOME);
    const source = skillSource(skillsRoot, skill);
    return [...(source ? [{ root: path.dirname(skillsRoot), source }] : []), ...additional];
  }
  return [...homes(copilotHome).map(root => ({ root, source: skillSource(path.join(root, 'skills'), skill) })).filter(item => item.source), ...additional];
}

function coversSource(input, text) {
  const count = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
  const ranges = [];
  if (input.startLine !== undefined || input.endLine !== undefined) ranges.push([input.startLine ?? 1, input.endLine ?? Infinity]);
  if (input.offset !== undefined) ranges.push([input.offset, Infinity]);
  for (const limit of [input.lines, input.limit]) if (limit !== undefined) ranges.push([input.offset ?? 1, (input.offset ?? 1) + limit - 1]);
  if (input.view_range !== undefined) {
    if (!Array.isArray(input.view_range) || input.view_range.length !== 2) return false;
    ranges.push([input.view_range[0], input.view_range[1] === -1 ? Infinity : input.view_range[1]]);
  }
  return ranges.every(([start, end]) => Number.isInteger(start) && start === 1 && (end === Infinity || Number.isInteger(end) && end >= count));
}

function returnedWholeSource(value, text) {
  if (typeof value !== 'string' || value.length > 2 * 1024 * 1024) return false;
  const wanted = text.replace(/\r\n/g, '\n').replace(/\n$/, '');
  const actual = value.replace(/\r\n/g, '\n');
  if (actual.includes(wanted)) return true;
  // CLI view may prefix source lines with their numbers. Require every line,
  // in order, rather than treating a successful range as a whole-file read.
  const lines = wanted.split('\n');
  const numbered = actual.split('\n').map(line => line.match(/^\s*(\d+)(?:[.:|]|[→│]) ?(.*)$/));
  for (let i = 0; i + lines.length <= numbered.length; i++) {
    if (lines.every((line, j) => numbered[i + j] && +numbered[i + j][1] === j + 1 && numbered[i + j][2] === line)) return true;
  }
  return false;
}

function returnedText(value) {
  if (typeof value === 'string') return value.length <= 2 * 1024 * 1024 ? [value] : null;
  const blocks = Array.isArray(value) ? value : value?.type === 'text' ? [value] : null;
  if (!blocks?.length || blocks.length > MAX_SKILL_BYTES) return null;
  const parts = [];
  let size = 0;
  for (const block of blocks) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') return null;
    size += block.text.length;
    if (size > 2 * 1024 * 1024) return null;
    parts.push(block.text);
  }
  return [parts.join(''), parts.join('\n')];
}

/** Recorded adapter evidence, not an authenticated native-host transcript. */
export function readSkillActivation(payload, { copilotHome, additionalSources = [], restrictSources = false } = {}) {
  additionalSources = Array.isArray(additionalSources) ? additionalSources : [];
  const normalizedInput = normalizeToolPayload(payload);
  if (!SKILL_READ_TOOLS.has(normalizedInput.toolName)) return null;
  for (const key of ['tool_name', 'toolName']) {
    if (Object.hasOwn(payload, key) && (typeof payload[key] !== 'string' || !payload[key].trim())) return null;
  }
  const usablePath = value => typeof value === 'string' && value.length > 0 && value === value.trim();
  const canonicalSkill = value => typeof value === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
  const envelope = value => {
    if (value === undefined) return { ok: true, value: null };
    if (value === null) return { ok: false };
    if (typeof value === 'object' && !Array.isArray(value)) return { ok: true, value };
    if (typeof value !== 'string') return { ok: false };
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { ok: true, value: parsed } : { ok: false };
    } catch { return { ok: false }; }
  };
  const rawPaths = [];
  const takeRaw = value => {
    if (value === undefined) return true;
    if (!usablePath(value)) return false;
    rawPaths.push(value);
    return true;
  };
  const envelopes = [payload.tool_input, payload.toolArgs, payload.toolInput].map(envelope);
  if (envelopes.some(item => !item.ok)) return null;
  const rawObjects = [payload, ...envelopes.map(item => item.value)].filter(value => value && typeof value === 'object' && !Array.isArray(value));
  for (const object of rawObjects) {
    for (const key of ['filePath', 'file_path', 'path']) {
      if (Object.hasOwn(object, key) && !takeRaw(object[key])) return null;
    }
  }
  for (const input of rawObjects) {
    for (const key of ['files', 'edits', 'replacements']) {
      if (!Object.hasOwn(input, key) || input[key] === undefined) continue;
      if (!Array.isArray(input[key])) return null;
      for (const item of input[key]) {
        if (typeof item === 'string') { if (!takeRaw(item)) return null; continue; }
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const aliases = ['filePath', 'file_path', 'path'].filter(alias => Object.hasOwn(item, alias)).map(alias => item[alias]);
        if (!aliases.length) return null;
        if (aliases.some(alias => !usablePath(alias) || hasParentTraversal(alias))) return null;
        const resolvedAliases = aliases.map(alias => path.resolve(normalizedInput.workspace, filesystemPath(alias)));
        if (resolvedAliases.some(alias => !samePath(alias, resolvedAliases[0]))) return null;
        rawPaths.push(aliases[0]);
      }
    }
  }
  const inputAliases = normalizedInput.toolInput || {};
  const aliasKeys = ['skill', 'skillName', 'name'].filter(key => Object.hasOwn(inputAliases, key));
  if (aliasKeys.some(key => !canonicalSkill(inputAliases[key]))) return null;
  if (new Set(aliasKeys.map(key => inputAliases[key])).size > 1) return null;
  const pathSkills = [...new Set(rawPaths.map(target => String(filesystemPath(target)).replaceAll('\\', '/').match(/(?:^|\/)(?:skills\/)?([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md(?:$|[?#])/i)?.[1]?.toLowerCase()).filter(Boolean))];
  if (pathSkills.length > 1) return null;
  if (aliasKeys.length && pathSkills.length && aliasKeys.some(key => inputAliases[key].toLowerCase() !== pathSkills[0])) return null;
  const resolvedRaw = rawPaths.map(target => path.resolve(normalizedInput.workspace, filesystemPath(target)));
  if (resolvedRaw.some(target => !samePath(target, resolvedRaw[0]))) return null;
  // Do not erase a redirect followed by '..' before checking its identity:
  // filesystem lookup can read different bytes than path.resolve predicts.
  if (rawPaths.some(hasParentTraversal) || normalizedInput.targets.some(hasParentTraversal) || [payload.workspace, payload.cwd].some(hasParentTraversal)) return null;
  const selectedExtra = additionalSources.find(source => normalizedInput.targets.some(target => samePath(path.resolve(normalizedInput.workspace, filesystemPath(target)), source)));
  const skill = activatedSkillFromPayload(payload) || (selectedExtra ? path.basename(path.dirname(selectedExtra)) : null);
  if (!skill || !toolMutationSucceeded(payload)) return null;
  const normalized = normalizeToolPayload(payload), input = normalized.toolInput;
  if (normalized.terminalEffects.hasOpaque) return null;
  const candidates = [];
  for (const candidate of [...rawPaths, ...normalized.targets]) {
    const requested = path.resolve(normalized.workspace, filesystemPath(candidate));
    if (!candidates.some(existing => samePath(existing, requested))) candidates.push(requested);
  }
  const source = selectedSources(skill, copilotHome, additionalSources).filter(({ source }) => !restrictSources || additionalSources.some(allowed => samePath(allowed, source.path))).find(({ root, source }) => {
    if (!candidates.length) return ['read_skill', 'readSkill', 'skill'].includes(normalized.toolName);
    return candidates.length === 1 && (samePath(candidates[0], path.join(root, 'skills', skill, 'SKILL.md')) || samePath(candidates[0], source.path));
  })?.source;
  if (!source || !coversSource(input, source.text)) return null;
  const observed = result => typeof result === 'string' ? { content: result } : result;
  const results = [payload.tool_response, payload.tool_result, payload.toolResult].map(observed).filter(result => result && typeof result === 'object');
  if (payload.truncated === true || results.some(result => result.truncated === true)) return null;
  const texts = results.flatMap(result => ['text_result_for_llm', 'textResultForLlm', 'content']
    .filter(key => Object.hasOwn(result, key)).map(key => returnedText(result[key])));
  if (texts.some(versions => !versions?.some(value => returnedWholeSource(value, source.text)))
    || results.some(result => result.sha256 !== undefined && result.sha256 !== source.sha256)) return null;
  const complete = texts.length > 0 || normalized.toolName !== 'skill' && candidates.length > 0 && results.some(result => result.truncated === false);
  if (!complete) return null;
  return { skill, source: { version: 1, path: source.path, sha256: source.sha256 } };
}

export function skillActivationSourceCurrent(activation, skill, { copilotHome, additionalSources = [] } = {}) {
  const binding = activation?.source;
  return binding?.version === 1 && typeof binding.path === 'string' && selectedSources(skill, copilotHome, additionalSources).some(({ source }) => samePath(source.path, binding.path) && source.sha256 === binding.sha256);
}
