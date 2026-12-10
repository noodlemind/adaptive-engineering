import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_JAR_LOCATIONS = Object.freeze([
  () => path.join(os.homedir(), '.local', 'share', 'tla', 'tla2tools.jar'),
  () => path.join(os.homedir(), '.tla', 'tla2tools.jar'),
  () => '/usr/local/lib/tla2tools.jar',
  () => '/opt/homebrew/share/tla/tla2tools.jar',
]);

const TOOL_SPECS = Object.freeze({
  tlc: {
    binaries: ['tlc'],
    kind: 'model-checker',
    bestFor: 'state machines, concurrency, retries, lease races, distributed protocols',
    installHint: 'Install TLA+ tools (tla2tools.jar + Java, or `brew install tlaplus` / mise)',
  },
  quint: {
    binaries: ['quint'],
    kind: 'model-checker',
    bestFor: 'state machines and protocol specs using TypeScript-like TLA+ syntax',
    installHint: 'npm install -g @informalsystems/quint',
  },
  apalache: {
    binaries: ['apalache-mc'],
    kind: 'symbolic-model-checker',
    bestFor: 'bounded symbolic model checking of TLA+ specs with larger data domains',
    installHint: 'Install apalache-mc from informalsystems/apalache',
  },
  z3: {
    binaries: ['z3'],
    kind: 'smt-solver',
    bestFor: 'boolean policy/RBAC rules, routing precedence, boundary contradictions, arithmetic invariants',
    installHint: 'brew install z3 / apt install z3 / pip install z3-solver',
  },
  lean: {
    binaries: ['lake', 'lean'],
    kind: 'proof-assistant',
    bestFor: 'unbounded mathematical invariants, parser/encoder correctness, financial kernels',
    installHint: 'Install elan + Lean 4 toolchain (elan-init)',
  },
  coq: {
    binaries: ['coqc'],
    kind: 'proof-assistant',
    bestFor: 'mechanized proofs and certified algorithms',
    installHint: 'Install Rocq/Coq via opam or system package manager',
  },
  kani: {
    binaries: ['cargo-kani', 'kani'],
    kind: 'code-verifier',
    bestFor: 'Rust memory safety, panic freedom, arithmetic overflow, data-structure invariants',
    installHint: 'cargo install --locked kani-verifier && cargo kani setup',
  },
  cbmc: {
    binaries: ['cbmc'],
    kind: 'code-verifier',
    bestFor: 'C/C++ bounded model checking (UB, buffer bounds, integer overflow)',
    installHint: 'brew install cbmc / apt install cbmc',
  },
});

function isExecutableFile(fullPath, platform) {
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Locate an executable on PATH without spawning external `which`/`where` binaries. */
export function findExecutable(name, { env = process.env, platform = process.platform } = {}) {
  if (!name || typeof name !== 'string' || /[\\/]/.test(name)) return null;
  const pathRaw = env?.PATH || env?.Path || '';
  if (!pathRaw) return null;
  const dirs = pathRaw.split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32'
    ? [...new Set([...(env?.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean), ''])]
    : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, ext && !name.toLowerCase().endsWith(ext.toLowerCase()) ? `${name}${ext}` : name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function findTlaJar({ env = process.env } = {}) {
  const candidates = [];
  if (env?.TLA2TOOLS_JAR) candidates.push(env.TLA2TOOLS_JAR);
  for (const fn of DEFAULT_JAR_LOCATIONS) {
    try { candidates.push(fn()); } catch { /* ignore homedir errors */ }
  }
  for (const candidate of candidates) {
    try {
      if (candidate && fs.statSync(candidate).isFile()) return candidate;
    } catch { /* missing */ }
  }
  return null;
}

/** Detect locally installed Layer-4 formal verification toolchains without downloading anything. */
export function detectFormalTools({ env = process.env, platform = process.platform } = {}) {
  const javaPath = findExecutable('java', { env, platform });
  const jarPath = findTlaJar({ env });
  const tools = {};
  const available = [];
  const missing = [];

  for (const [id, spec] of Object.entries(TOOL_SPECS)) {
    let foundPath = null;
    for (const bin of spec.binaries) {
      foundPath = findExecutable(bin, { env, platform });
      if (foundPath) break;
    }
    const viaJava = id === 'tlc' && !foundPath && Boolean(javaPath && jarPath);
    const installed = Boolean(foundPath || viaJava);
    tools[id] = {
      installed,
      path: foundPath || (viaJava ? javaPath : null),
      ...(id === 'tlc' ? { jarPath: viaJava ? jarPath : null, mode: foundPath ? 'binary' : viaJava ? 'java-jar' : null } : {}),
      kind: spec.kind,
      bestFor: spec.bestFor,
      installHint: spec.installHint,
    };
    if (installed) available.push(id);
    else missing.push(id);
  }

  return {
    schema: 1,
    available,
    missing,
    tools,
  };
}
