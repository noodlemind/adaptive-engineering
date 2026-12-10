import fs from 'node:fs';
import path from 'node:path';
import { assertNoSymlinkAncestors, readFileNoFollow } from '../fs-safe.mjs';

const FORMAL_KEYS = new Set(['tool', 'spec', 'covered_files', 'sync_commit', 'bounds', 'negative_control']);
const MAX_SPEC_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isRepoRelativeSafe(rel) {
  if (typeof rel !== 'string' || !rel.trim() || CONTROL_CHAR_RE.test(rel)) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const posix = rel.replaceAll('\\', '/');
  if (posix.startsWith('/')) return false;
  const segments = posix.split('/');
  return !segments.some((seg) => seg === '..');
}

/** Validate `.ae-project/checks.yaml` `formal` metadata on a `proof: formal` check. */
export function validateFormalConfig(name, config) {
  const formal = config?.formal;
  if (formal === undefined) return null;
  if (config?.proof !== 'formal') {
    return `${name}.formal requires ${name}.proof to be formal`;
  }
  if (!formal || typeof formal !== 'object' || Array.isArray(formal)) {
    return `${name}.formal must be a mapping`;
  }
  for (const key of Object.keys(formal)) {
    if (!FORMAL_KEYS.has(key)) return `${name}.formal.${key} is not a supported field`;
  }
  if (formal.tool !== undefined) {
    if (typeof formal.tool !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,40}$/i.test(formal.tool)) {
      return `${name}.formal.tool must be a tool identifier (tlc, quint, z3, lean, coq, kani, cbmc, dbc)`;
    }
  }
  if (formal.spec !== undefined && !isRepoRelativeSafe(formal.spec)) {
    return `${name}.formal.spec must be a safe repo-relative path`;
  }
  if (formal.covered_files !== undefined) {
    if (!Array.isArray(formal.covered_files) || formal.covered_files.length === 0 || formal.covered_files.length > 100) {
      return `${name}.formal.covered_files must be an array of 1 to 100 repo-relative paths or globs`;
    }
    for (const pattern of formal.covered_files) {
      if (!isRepoRelativeSafe(pattern)) {
        return `${name}.formal.covered_files entry ${JSON.stringify(pattern)} must be a safe repo-relative path or glob`;
      }
    }
  }
  if (formal.sync_commit !== undefined) {
    if (typeof formal.sync_commit !== 'string' || !/^[a-f0-9]{7,40}$/.test(formal.sync_commit)) {
      return `${name}.formal.sync_commit must be a 7 to 40 character lowercase hex commit SHA`;
    }
  }
  for (const textField of ['bounds', 'negative_control']) {
    if (formal[textField] !== undefined) {
      if (typeof formal[textField] !== 'string' || !formal[textField].trim() || formal[textField].length > 400 || CONTROL_CHAR_RE.test(formal[textField])) {
        return `${name}.formal.${textField} must be a non-empty string up to 400 characters`;
      }
    }
  }
  return null;
}

function stripLeanComments(source) {
  let out = '';
  let depth = 0;
  let inLine = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += '\n';
      }
      continue;
    }
    if (depth === 0 && ch === '-' && next === '-') {
      inLine = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '-') {
      depth += 1;
      i += 1;
      continue;
    }
    if (depth > 0 && ch === '-' && next === '/') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function stripCoqComments(source) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '(' && next === '*') {
      depth += 1;
      i += 1;
      continue;
    }
    if (depth > 0 && ch === '*' && next === ')') {
      depth -= 1;
      i += 1;
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out;
}

function stripTlaComments(source) {
  return source
    .replace(/\(\*[\s\S]*?\*\)/g, '')
    .split('\n')
    .map((line) => line.replace(/\\\*.*$/, ''))
    .join('\n');
}

function detectTool(tool, specPath) {
  if (tool) return String(tool).toLowerCase();
  const ext = path.extname(String(specPath || '')).toLowerCase();
  if (ext === '.lean') return 'lean';
  if (ext === '.v') return 'coq';
  if (ext === '.smt2') return 'z3';
  if (ext === '.tla') return 'tlc';
  if (ext === '.qnt') return 'quint';
  return '';
}

/** Fail closed on incomplete proofs (`sorry`, `Admitted.`, Z3 `unknown`, unchecked TLC rules). */
export function scanFormalAntiCheat({ workspace, specPath = null, tool = null, stdout = '', stderr = '' } = {}) {
  const findings = [];
  const kind = detectTool(tool, specPath);
  let specText = null;
  let resolvedSpec = null;

  if (specPath && workspace) {
    if (!isRepoRelativeSafe(specPath)) {
      findings.push({ code: 'unsafe-spec-path', message: `Formal spec path escapes workspace: ${specPath}` });
    } else if (!assertNoSymlinkAncestors(workspace, specPath)) {
      findings.push({ code: 'symlink-spec-path', message: `Formal spec path has a symlinked ancestor: ${specPath}` });
    } else {
      resolvedSpec = path.join(workspace, specPath);
      specText = readFileNoFollow(resolvedSpec, { root: workspace, maxBytes: MAX_SPEC_BYTES });
      if (specText === null) {
        findings.push({ code: 'unreadable-spec', message: `Formal spec file missing or unreadable: ${specPath}` });
      }
    }
  }

  const combinedOutput = `${stdout || ''}\n${stderr || ''}`;

  if (kind === 'lean' && specText !== null) {
    const code = stripLeanComments(specText);
    if (/\bsorry\b/.test(code) || /\bsorryAx\b/.test(code)) {
      findings.push({ code: 'lean-sorry', message: 'Lean spec contains incomplete `sorry` / `sorryAx` proof gap' });
    }
    if (/\bnative_decide\b/.test(code)) {
      findings.push({ code: 'lean-native-decide', message: 'Lean spec uses `native_decide` outside kernel reduction' });
    }
    if (/^\s*(?:(?:private|protected|noncomputable)\s+)*axiom\s+/m.test(code)) {
      findings.push({ code: 'lean-custom-axiom', message: 'Lean spec declares an unproven custom `axiom`' });
    }
  }

  if (kind === 'coq' && specText !== null) {
    const code = stripCoqComments(specText);
    if (/\b(?:Admitted|admit)\s*\./.test(code)) {
      findings.push({ code: 'coq-admitted', message: 'Coq proof contains `Admitted.` or `admit.`' });
    }
    if (/^\s*Axiom\s+/m.test(code)) {
      findings.push({ code: 'coq-axiom', message: 'Coq file declares an unproven `Axiom`' });
    }
  }

  if (kind === 'z3' || kind === 'smt') {
    const lines = combinedOutput.split(/\r?\n/).map((line) => line.trim().toLowerCase());
    if (lines.includes('unknown') || lines.includes('timeout')) {
      findings.push({ code: 'z3-inconclusive', message: 'Z3 solver returned `unknown` or `timeout`' });
    }
  }

  if (kind === 'tlc' || kind === 'tla+') {
    if (/Rules not checked|Model checking aborted/i.test(combinedOutput)) {
      findings.push({ code: 'tlc-incomplete', message: 'TLC output reports unchecked rules or aborted exploration' });
    }
    const zeroMatch = /The number of states generated:\s*(\d+)/.exec(combinedOutput);
    if (zeroMatch && Number(zeroMatch[1]) === 0) {
      findings.push({ code: 'tlc-zero-states', message: 'TLC generated 0 states' });
    }
    if (resolvedSpec && specPath && /\.tla$/i.test(specPath)) {
      const cfgRel = specPath.replace(/\.tla$/i, '.cfg');
      const cfgFull = path.join(workspace, cfgRel);
      const cfgStat = fs.lstatSync(cfgFull, { throwIfNoEntry: false });
      if (!assertNoSymlinkAncestors(workspace, cfgRel) || (cfgStat && cfgStat.isSymbolicLink())) {
        findings.push({ code: 'tlc-unsafe-cfg', message: `TLC config ${cfgRel} is symlinked or unsafe` });
      } else if (cfgStat) {
        const cfgText = readFileNoFollow(cfgFull, { root: workspace, maxBytes: MAX_SPEC_BYTES });
        if (cfgText === null) {
          findings.push({ code: 'tlc-unreadable-cfg', message: `TLC config ${cfgRel} is unreadable or nonregular` });
        } else {
          const cleanCfg = stripTlaComments(cfgText);
          if (!/\b(?:INVARIANT|INVARIANTS|PROPERTY|PROPERTIES)\b/.test(cleanCfg)) {
            findings.push({ code: 'tlc-no-invariant', message: `TLC config ${cfgRel} declares no INVARIANT or PROPERTY` });
          }
        }
      }
    }
  }

  return {
    passed: findings.length === 0,
    tool: kind || null,
    spec: specPath || null,
    findings,
  };
}
