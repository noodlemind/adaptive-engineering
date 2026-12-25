import fs from 'node:fs';
import { cmdOutput } from '../../sandbox/vercel-sandbox.mjs';
import { redactSecrets } from '../../docker/run-container.mjs';

export async function run(sandbox, cmd, args, { env, cwd = '/workspace', sudo = false, signal, timeout = 120000 } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const result = await sandbox.runCommand({
    cmd, args, env, cwd, sudo, signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  });
  const [stdout, stderr] = await Promise.all([cmdOutput(result, 'stdout'), cmdOutput(result, 'stderr')]);
  if (result.exitCode !== 0) throw new Error(redactSecrets((stderr || stdout || 'command failed').slice(-1500)));
  return stdout;
}

export async function createRemote(sandbox, env) {
  const guest = '/tmp/pi-guest.mjs';
  await sandbox.writeFiles([{ path: guest, content: fs.readFileSync(new URL('./guest.mjs', import.meta.url)) }]);
  return async (payload, signal) => {
    const output = await run(sandbox, 'node', [guest, JSON.stringify(payload)], { env, signal, timeout: 160000 });
    const { result, error } = JSON.parse(output);
    if (error) throw new Error(error);
    return result;
  };
}
