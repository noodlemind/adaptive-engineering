import path from 'node:path';
import YAML from 'yaml';
import { readFileNoFollow } from './fs-safe.mjs';

const SUPPORTED_HOST_TOOLS = new Set(['agent', 'ae/*', 'edit', 'edit/editFiles', 'execute', 'execute/getTerminalOutput', 'githubRepo', 'read', 'read/problems', 'read/terminalLastCommand', 'search', 'search/changes', 'search/codebase', 'search/usages', 'web/fetch']);

export const primitivePath = (type, name) => ({ skill: `skills/${name}/SKILL.md`, agent: `agents/${name}.agent.md`, instruction: `instructions/${name}.instructions.md` })[type];
export const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const primitiveError = message => Object.assign(new Error(message), { code: 'E_USAGE', exit: 2, hint: 'ae help resources' });

export function primitiveFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text || '');
  if (!match) throw primitiveError('Primitive needs YAML frontmatter');
  const fm = YAML.parse(match[1], { maxAliasCount: 50 });
  if (!fm || typeof fm !== 'object' || Array.isArray(fm)) throw primitiveError('Frontmatter must be a mapping');
  return fm;
}

export function validatePrimitiveContent({ type, name, text, root, rel, shipped = false }) {
  const errors = [], references = [];
  if (!namePattern.test(name || '') || !primitivePath(type, name)) errors.push('Unknown type or noncanonical name');
  if (typeof text !== 'string' || Buffer.byteLength(text) > 65536) errors.push('Primitive must be UTF-8 text of at most 64 KiB');
  let fm;
  try { fm = primitiveFrontmatter(text); } catch (error) { errors.push(error.message); }
  if (!fm) return { valid: false, errors, references, frontmatter: null };
  if ((!shipped || type === 'skill') && fm.name !== name) errors.push('Frontmatter name must match the canonical path');
  const cap = type === 'agent' ? 180 : type === 'skill' ? 220 : 512;
  if (typeof fm.description !== 'string' || !fm.description.trim() || /^TODO\b/i.test(fm.description) || fm.description.length > cap) errors.push(`Description must contain 1–${cap} authored characters`);
  if ('model' in fm) errors.push('Provider model pinning is unsupported in the host-neutral corpus');
  if (type === 'skill') {
    for (const label of ['Should trigger', 'Should not trigger']) {
      const match = new RegExp(`(?:\\*\\*|#{1,6} )${label}:?(?:\\*\\*)?[^\\n]*\\n([\\s\\S]*?)(?=\\n(?:#{1,6} |\\*\\*)|$)`, 'i').exec(text);
      const examples = match?.[1].split('\n').filter(line => /^\s*[-*] /.test(line) && !/TODO|\[scenario\]|\[prompt\]/i.test(line)) || [];
      if (examples.length < 3) errors.push(`${label} needs at least three concrete examples`);
    }
  }
  if (type === 'agent') {
    for (const key of ['tools', 'agents']) if (!Array.isArray(fm[key]) || fm[key].some(v => typeof v !== 'string' || !v.trim())) errors.push(`${key} must be an explicit array of names`);
    if (!shipped && fm['user-invocable'] !== false) errors.push('Personal specialists must declare user-invocable: false');
    const guardrail = /\n## (?:Guardrails|Safety|Boundaries)\s*\n([\s\S]*?)(?=\n## |$)/i.exec(text)?.[1]?.trim();
    if (!guardrail || /^TODO\b/i.test(guardrail)) errors.push('Agent needs an authored guardrail section');
    if (/^\s*TODO\s*$/m.test(text)) errors.push('Agent has unfinished placeholder sections');
    if (Array.isArray(fm.tools) && fm.tools.some(tool => !SUPPORTED_HOST_TOOLS.has(tool))) errors.push('Unsupported host tool declaration');
  }
  if (type === 'instruction' && (typeof fm.applyTo !== 'string' || !fm.applyTo.trim() || /^TODO\b/i.test(fm.applyTo))) errors.push('Instruction needs an applyTo glob');
  if (!shipped && type === 'instruction') for (const label of ['Good example', 'Bad example']) {
    const section = new RegExp(`\\n## ${label}\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, 'i').exec(text)?.[1]?.trim();
    if (!section || /^TODO\b/i.test(section)) errors.push(`${label} needs a concrete authored example`);
  }
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^(?:[a-z]+:|~\/|\/)/i.test(target)) continue;
    if (!root || !rel) { references.push({ path: target, status: 'unverified' }); continue; }
    const file = path.resolve(root, path.dirname(rel), target), relative = path.relative(root, file);
    const exists = !relative.startsWith('..') && readFileNoFollow(file, { root, maxBytes: 1024 * 1024 }) !== null;
    references.push({ path: relative, status: exists ? 'present' : 'missing' });
    if (!exists) errors.push(`Reference is missing, unreadable or outside the resource root: ${target}`);
  }
  return { valid: !errors.length, errors, references, frontmatter: fm };
}
