import { cmdOutput } from '../sandbox/vercel-sandbox.mjs';

const ARMS = [
  { id: 'bare', attach: null, piDirect: false },
  { id: 'ae-both', attach: 'both', piDirect: false },
  { id: 'ae-pi-direct', attach: 'both', piDirect: true },
  { id: 'ae-pi-selective', attach: 'both', piDirect: true },
];

export const DELIVERY_TOOLS = ['ae_orient', 'ae_plan_new', 'ae_review_prepare', 'ae_finish'];

// Pi's CLI flag sets server exposure only. The per-tool override belongs in
// the fresh VM's user configuration. Refuse to overwrite an existing profile.
const CREATE_CONFIG = `
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = path.join(os.homedir(), '.pi', 'agent');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'mcp.json'), process.argv[1], { flag: 'wx', mode: 0o600 });
`;

export function benchmarkArms({ arms, driver, verifyOracle }) {
  if (verifyOracle) return [{ id: 'oracle', attach: null }];
  return arms.split(',').map(id => {
    const arm = ARMS.find(a => a.id === id.trim());
    if (!arm) throw new Error(`Unknown arm: ${id}`);
    if (arm.piDirect && driver !== 'pi') throw new Error('ae-pi-direct requires Pi');
    return arm;
  });
}

// Only call in a disposable, single-trial VM. Pi does not load the root
// .mcp.json attachment. Leave the product checkout and host profile alone.
export async function connectSandboxPi(sandbox, workspace = '/workspace', arm = {}) {
  const started = Date.now();
  const run = args => sandbox.runCommand({ cmd: 'pi', args: ['mcp', ...args], cwd: '/', signal: AbortSignal.timeout(30_000) });
  const failed = { connected: false };
  const args = ['mcp', 'serve', '--workspace', workspace, '--ae-home', '/ae-state'];
  const selective = arm.id === 'ae-pi-selective';
  const exposure = selective ? 'deferred' : 'direct';
  const toolExposure = selective ? Object.fromEntries(DELIVERY_TOOLS.map(name => [name, 'direct'])) : undefined;
  const added = selective
    ? await sandbox.runCommand({
      cmd: 'node', cwd: '/', signal: AbortSignal.timeout(30_000),
      args: ['--input-type=module', '-e', CREATE_CONFIG, JSON.stringify({ mcpServers: { ae: { command: 'ae', args, exposure, toolExposure } } })],
    })
    : await run(['add', 'ae', '--exposure', exposure, '--', 'ae', ...args]);
  if (added.exitCode !== 0) return failed;
  const listed = await run(['list', '--json']);
  if (listed.exitCode !== 0) return failed;
  const text = await cmdOutput(listed, 'stdout');
  let data;
  try { data = JSON.parse(text); } catch { return failed; }
  const server = data?.servers?.find(s => s.name === 'ae');
  if (!server?.enabled || server.state !== 'connected' || server.exposure !== exposure
    || !Array.isArray(server.tools) || !DELIVERY_TOOLS.every(name => server.tools.includes(name))) return failed;
  return { connected: true, exposure, toolExposure, tools: server.tools, setupMs: Date.now() - started };
}
