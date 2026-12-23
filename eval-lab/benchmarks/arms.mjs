import { cmdOutput } from '../sandbox/vercel-sandbox.mjs';

const ARMS = [
  { id: 'bare', attach: null, piDirect: false },
  { id: 'ae-both', attach: 'both', piDirect: false },
  { id: 'ae-pi-direct', attach: 'both', piDirect: true },
];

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
export async function connectSandboxPi(sandbox, workspace = '/workspace') {
  const started = Date.now();
  const run = args => sandbox.runCommand({ cmd: 'pi', args: ['mcp', ...args], cwd: '/', signal: AbortSignal.timeout(30_000) });
  const failed = { connected: false };
  const added = await run(['add', 'ae', '--exposure', 'direct', '--', 'ae', 'mcp', 'serve', '--workspace', workspace, '--ae-home', '/ae-state']);
  if (added.exitCode !== 0) return failed;
  const listed = await run(['list', '--json']);
  if (listed.exitCode !== 0) return failed;
  const text = await cmdOutput(listed, 'stdout');
  let data;
  try { data = JSON.parse(text); } catch { return failed; }
  const server = data?.servers?.find(s => s.name === 'ae');
  const required = ['ae_orient', 'ae_plan_new', 'ae_review_prepare', 'ae_finish'];
  if (!server?.enabled || server.state !== 'connected' || server.exposure !== 'direct'
    || !Array.isArray(server.tools) || !required.every(name => server.tools.includes(name))) return failed;
  return { connected: true, exposure: server.exposure, tools: server.tools, setupMs: Date.now() - started };
}
