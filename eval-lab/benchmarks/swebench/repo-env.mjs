export const PREFERRED_REPOS = [
  'pytest-dev/pytest',
  'pallets/flask',
  'psf/requests',
  'sympy/sympy',
  'django/django',
  'pylint-dev/pylint',
  'sphinx-doc/sphinx',
  'pydata/xarray',
];

export const REPO_ENV = {
  'pytest-dev/pytest': {
    python: '3.10',
    minVersion: '6.2',
    deps: ['pytest<8', 'py', 'hypothesis', 'pygments', 'packaging', 'pluggy', 'iniconfig', 'attrs', 'xmlschema'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import pytest; import subprocess, sys; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'pallets/flask': {
    python: '3.10',
    minVersion: '2.0',
    deps: ['pytest<8', 'werkzeug<3', 'jinja2<3.2', 'itsdangerous', 'click', 'blinker'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import flask; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'psf/requests': {
    python: '3.10',
    minVersion: '2.25',
    deps: ['pytest<8', 'pytest-httpbin<2', 'httpbin', 'werkzeug<2.1', 'urllib3<2', 'certifi', 'charset-normalizer', 'idna', 'pysocks'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import requests; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'sympy/sympy': {
    python: '3.10',
    minVersion: '1.8',
    deps: ['pytest<8', 'mpmath<1.4'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'sympy',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import sympy; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'django/django': {
    python: '3.10',
    minVersion: '3.2',
    deps: ['asgiref', 'sqlparse', 'pytz', 'tzdata'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'django',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import django; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'pylint-dev/pylint': {
    python: '3.10',
    minVersion: '2.14',
    deps: ['pytest<8', 'toml', 'tomlkit', 'astroid<3.2', 'isort', 'mccabe', 'platformdirs', 'dill'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import pylint; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'sphinx-doc/sphinx': {
    python: '3.10',
    minVersion: '4.3',
    deps: ['pytest<8', 'docutils<0.20', 'jinja2<3.1.5', 'pygments', 'alabaster<0.7.17', 'imagesize', 'requests', 'packaging', 'babel', 'snowballstemmer', 'sphinxcontrib-applehelp<1.0.8', 'sphinxcontrib-devhelp<1.0.6', 'sphinxcontrib-htmlhelp<2.0.5', 'sphinxcontrib-jsmath', 'sphinxcontrib-qthelp<1.0.7', 'sphinxcontrib-serializinghtml<1.1.10'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import sphinx; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
  'pydata/xarray': {
    python: '3.10',
    minVersion: '2022.03',
    deps: ['pytest<8', 'numpy<2', 'pandas<2.1', 'packaging', 'dask'],
    installCmd: 'uv pip install --python /opt/venv/bin/python --no-deps -e .',
    runner: 'pytest',
    checkCmd: ['/opt/venv/bin/python', '-c', 'import xarray; import subprocess; files = [f for f in subprocess.check_output(["git", "diff", "--name-only", "HEAD"]).decode().splitlines() if f.endswith(".py")]; [compile(open(f).read(), f, "exec") for f in files]'],
  },
};

export function getRepoEnv(repo) {
  return REPO_ENV[repo] || {
    python: '3.10',
    deps: ['pytest'],
    installCmd: 'uv pip install --python /opt/venv/bin/python -e .',
    runner: 'pytest',
    fallbackProof: 'behavior',
    checkCmd: ['/opt/venv/bin/pytest', '-q', '--maxfail=1'],
  };
}

export function extractAllPatchFiles(patchText) {
  const files = new Set();
  for (const m of String(patchText || '').matchAll(/^diff --git a\/(\S+) b\/(\S+)/gm)) {
    if (m[1] && m[1] !== '/dev/null') files.add(m[1]);
    if (m[2] && m[2] !== '/dev/null') files.add(m[2]);
  }
  return [...files];
}

export function extractPatchTestFiles(testPatch) {
  const files = new Set();
  for (const m of String(testPatch || '').matchAll(/^diff --git a\/(\S+) b\/(\S+)/gm)) {
    if (m[2] && /test/i.test(m[2]) && m[2].endsWith('.py')) files.add(m[2]);
  }
  return [...files];
}

export function buildTestCommand(repo, testIds, testPatch = '') {
  const cfg = getRepoEnv(repo);
  if (!Array.isArray(testIds) || testIds.length === 0) return null;
  if (cfg.runner === 'django') {
    // Some official IDs are first-line docstrings. Run their complete modules
    // instead of silently omitting them from a list of dotted method selectors.
    const dotted = testIds.map(djangoLabel).filter(Boolean);
    const modules = extractPatchTestFiles(testPatch)
      .filter(f => /^tests\/[\w/]+\.py$/.test(f))
      .map(f => f.slice(6, -3).replaceAll('/', '.'));
    const labels = [...new Set(dotted.length !== testIds.length && modules.length ? modules : dotted)];
    return { cmd: '/opt/venv/bin/python', args: ['tests/runtests.py', '--verbosity=2', '--parallel=1', ...labels], runner: 'django' };
  }
  if (cfg.runner === 'sympy') {
    const files = extractPatchTestFiles(testPatch);
    const expr = [...new Set(testIds.map(id => String(id).split('::').pop().trim()).filter(Boolean))].join(' or ');
    const args = ['-rA', '--tb=short', '-o', 'addopts=', ...(expr ? ['-k', expr] : []), ...files];
    return { cmd: '/opt/venv/bin/pytest', args, runner: 'pytest' };
  }
  return { cmd: '/opt/venv/bin/pytest', args: ['-rA', '--tb=short', '-o', 'addopts=', ...testIds], runner: 'pytest' };
}

export function qualifiesOracle({ failToPass, passToPass, base, reference, baseExit, referenceExit }) {
  const all = [...failToPass, ...passToPass];
  return baseExit === 1 && referenceExit === 0
    && failToPass.length > 0 && passToPass.length > 0 && new Set(all).size === all.length
    && failToPass.every(id => base[id] === 'fail')
    && passToPass.every(id => base[id] === 'pass')
    && all.every(id => reference[id] === 'pass');
}

// Duplicate records, skips and setup errors establish neither a pass nor a reproduced failure.
function verdicts(testIds, rows) {
  const seen = new Map();
  for (const [id, verdict] of rows) seen.set(id, seen.has(id) ? 'missing' : verdict);
  return Object.fromEntries(testIds.map(id => [id, seen.get(id.replace(/^\.\//, '')) ?? 'missing']));
}

export function parsePytestOutput(output, testIds) {
  const rows = [];
  const expected = new Set(testIds.map(id => id.replace(/^\.\//, '')));
  for (const line of String(output || '').split(/\r?\n/)) {
    const m = line.match(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(.+)$/);
    if (!m) continue;
    let id = m[2].replace(/^\.\//, '').trimEnd();
    if (m[1] !== 'PASSED' && !expected.has(id)) {
      // The parameter itself may contain the same separator as the failure detail.
      for (let split = id.lastIndexOf(' - '); split > 0; split = id.lastIndexOf(' - ', split - 1)) {
        if (expected.has(id.slice(0, split))) {
          id = id.slice(0, split);
          break;
        }
      }
    }
    rows.push([id, m[1] === 'PASSED' ? 'pass' : m[1] === 'FAILED' ? 'fail' : 'missing']);
  }
  return verdicts(testIds, rows);
}

function djangoLabel(id) {
  const match = id.match(/^(\w+) \(([\w.]+\.[\w.]+)\)$/);
  if (!match) return null;
  const [, name, dotted] = match;
  return dotted.endsWith('.' + name) ? dotted : dotted + '.' + name;
}

export function parseDjangoOutput(output, testIds) {
  const rows = [];
  const lines = String(output || '').split(/\r?\n/);
  const executedErrors = new Set();
  let error;
  for (const line of lines) {
    if (/^(?:={5,}|FAIL:|ERROR:)/.test(line)) error = line.startsWith('ERROR: ') ? line.slice(7) : null;
    const frame = error && line.match(/^  File ".+", line \d+, in (\w+)$/);
    if (frame && error.startsWith(frame[1] + ' (')) executedErrors.add(error);
  }
  for (const [i, line] of lines.entries()) {
    const match = line.match(/^(\w+ \([\w.]+\))(?:\s+\.{3} (.*))?\s*$/);
    if (!match) continue;
    const label = djangoLabel(match[1]);
    if (!label) continue;
    // Verbose unittest can put the docstring and verdict on a second line.
    const next = lines[i + 1] || '';
    const doc = match[2] == null && !/^\S+ \(/.test(next) && next.match(/^(.+?) \.{3} (ok|FAIL|ERROR|skipped.*)$/);
    const status = match[2] ?? doc?.[2];
    const failed = status === 'FAIL' || (status === 'ERROR' && executedErrors.has(match[1]));
    const verdict = status === 'ok' ? 'pass' : failed ? 'fail' : 'missing';
    rows.push(['method:' + label, verdict]);
    if (doc) rows.push(['description:' + doc[1], verdict]);
  }
  const keys = testIds.map(id => djangoLabel(id) ? 'method:' + djangoLabel(id) : 'description:' + id);
  const result = verdicts(keys, rows);
  return Object.fromEntries(testIds.map((id, i) => [id, result[keys[i]]]));
}

export function parseTestResults(repo, output, testIds, testPatch = '') {
  const cfg = getRepoEnv(repo);
  if (cfg.runner === 'django') return parseDjangoOutput(output, testIds);
  if (cfg.runner !== 'sympy') return parsePytestOutput(output, testIds);

  // SymPy records function names. Only resolve those inside the selected test files.
  const files = extractPatchTestFiles(testPatch);
  const candidates = testIds.map(id => id.includes('::') ? [id] : files.map(file => file + '::' + id));
  const results = parsePytestOutput(output, candidates.flat());
  return Object.fromEntries(testIds.map((id, i) => {
    const found = candidates[i].filter(key => results[key] !== 'missing');
    return [id, found.length === 1 ? results[found[0]] : 'missing'];
  }));
}
