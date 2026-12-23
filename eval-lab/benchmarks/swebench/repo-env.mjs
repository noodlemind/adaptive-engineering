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
    // Convert Django test names like "test_foo (module.ClassName)" -> "module.ClassName.test_foo"
    // Ignore subtest labels without a dotted module path (e.g. "DateTimeField").
    const labels = [...new Set(testIds
      .map(id => {
        const m = String(id).match(/^([^\s(]+)\s+\(([^)]+)\)$/);
        return m && m[2].includes('.') ? `${m[2]}.${m[1]}` : null;
      })
      .filter(Boolean))];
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

export function parsePytestOutput(output, testIds) {
  const results = Object.fromEntries(testIds.map(id => [id, 'missing']));
  const lines = String(output || '').split(/\r?\n/);
  const summaryMap = new Map();
  for (const line of lines) {
    const m = line.match(/^(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\s+(\S+)/);
    if (m) {
      summaryMap.set(m[2], m[1]);
    }
  }
  for (const id of testIds) {
    if (summaryMap.has(id)) {
      const s = summaryMap.get(id);
      results[id] = (s === 'PASSED' || s === 'XFAIL') ? 'pass' : 'fail';
      continue;
    }
    // Fuzzy match ignoring parametrization whitespace or leading ./
    const norm = id.replace(/^\.\//, '');
    let matched = null;
    for (const [k, v] of summaryMap.entries()) {
      if (k.replace(/^\.\//, '') === norm || k.endsWith(norm) || norm.endsWith(k)) {
        matched = v;
        break;
      }
    }
    if (matched) results[id] = (matched === 'PASSED' || matched === 'XFAIL') ? 'pass' : 'fail';
  }
  return results;
}

export function parseDjangoOutput(output, testIds) {
  const results = Object.fromEntries(testIds.map(id => [id, 'missing']));
  const lines = String(output || '').split(/\r?\n/);
  for (const id of testIds) {
    const m = String(id).match(/^([^\s(]+)\s+\(([^)]+)\)$/);
    const method = m ? m[1] : String(id).split('.').pop();
    const cls = m ? m[2] : '';
    const shortCls = cls.split('.').pop();
    let found = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes(method)) continue;
      if (shortCls && !line.includes(shortCls)) continue;
      const window = `${line} ${lines[i + 1] || ''}`;
      if (/\.\.\.\s*ok\b/i.test(window)) { found = 'pass'; break; }
      if (/\.\.\.\s*(FAIL|ERROR)\b/i.test(window)) { found = 'fail'; break; }
    }
    if (found) results[id] = found;
  }
  return results;
}

export function parseTestResults(repo, output, testIds) {
  const cfg = getRepoEnv(repo);
  return cfg.runner === 'django' ? parseDjangoOutput(output, testIds) : parsePytestOutput(output, testIds);
}
