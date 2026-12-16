import fs from 'node:fs';
import path from 'node:path';

export function npmCliPath() {
  const candidates = [];
  if (process.env.npm_execpath) candidates.push(process.env.npm_execpath);
  const execDir = path.dirname(process.execPath);
  candidates.push(path.join(execDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  candidates.push(path.join(execDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const direct = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (direct) return direct;
  const names = process.platform === 'win32' ? ['npm.cmd', 'npm'] : ['npm'];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const bin = path.join(dir, name);
      if (!fs.existsSync(bin)) continue;
      try {
        const real = fs.realpathSync(bin);
        if (/\.(?:c|m)?js$/i.test(real) && fs.existsSync(real)) return real;
      } catch { /* ignore */ }
      for (const rel of ['node_modules/npm/bin/npm-cli.js', '../lib/node_modules/npm/bin/npm-cli.js']) {
        const nearby = path.resolve(dir, rel);
        if (fs.existsSync(nearby)) return nearby;
      }
    }
  }
  return null;
}

/** Launch npm with Node when npm-cli.js is present. On Windows, cmd.exe runs npm.cmd. */
export function npmCommand(args) {
  const cli = npmCliPath();
  if (cli) return { command: process.execPath, args: [cli, ...args] };
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return { command: comspec, args: ['/d', '/s', '/c', ['npm.cmd', ...args].join(' ')] };
  }
  return { command: 'npm', args };
}

/** Global install shims sit in prefix/ on Windows and prefix/bin elsewhere. */
export function globalBin(prefix, name) {
  if (process.platform === 'win32') return path.join(prefix, `${name}.cmd`);
  return path.join(prefix, 'bin', name);
}

function quoteCmdArg(value) {
  const text = String(value);
  if (text.length === 0) return '""';
  if (!/[\s"&|<>^]/.test(text)) return text;
  return `"${text.replaceAll('"', '""')}"`;
}

/** Node cannot CreateProcess a .cmd shim. cmd.exe /d /s /c runs it without a nested shell. */
export function launchShim(prefix, name, args) {
  const shim = globalBin(prefix, name);
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return { command: comspec, args: ['/d', '/s', '/c', [shim, ...args].map(quoteCmdArg).join(' ')] };
  }
  return { command: shim, args };
}
