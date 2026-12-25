import path from 'node:path';
import { loadVercelSandboxSdk } from '../../sandbox/vercel-sandbox.mjs';
import { runSingleInstance, sweCheckPolicy } from '../../benchmarks/swebench/run.mjs';
import { runSingleWorkbuddyTask, workbuddyCheckPolicy, workbuddyPythonRuntime } from '../../benchmarks/workbuddy/run.mjs';
import { getRepoEnv } from '../../benchmarks/swebench/repo-env.mjs';
import { run } from './vercel.mjs';
import { digest } from './tasks.mjs';

export async function forkTask(task, snapshotId) {
  const prepare = task.suite === 'swebench' ? runSingleInstance : runSingleWorkbuddyTask;
  const fork = await prepare({
    ...task, snapshotId, opts: { maxSeconds: 360, maxPassToPass: Number.MAX_SAFE_INTEGER },
    prepared: async ({ sandbox, env }) => {
      await sandbox.updateNetworkPolicy('deny-all');
      const git = (...args) => run(sandbox, 'git', args, { env });
      const base = (await git('rev-parse', 'HEAD')).trim();
      if (task.instance && base !== task.instance.base_commit) throw new Error('Base revision mismatch');
      if ((await git('rev-list', '--count', '--all')).trim() !== '1') throw new Error('Unisolated repository history');
      if ((await git('status', '--porcelain')).trim()) throw new Error('Setup changed the product');
      const tree = (await git('rev-parse', 'HEAD^{tree}')).trim();
      const inherited = await run(sandbox, 'printenv', ['PATH']);
      const python = workbuddyPythonRuntime(inherited);
      const policy = task.instance ? sweCheckPolicy(getRepoEnv(task.instance.repo)) : workbuddyCheckPolicy(python);
      const dependencies = digest(await run(sandbox, 'uv', ['pip', 'freeze', '--python', '/opt/venv/bin/python']));
      // Vercel's minimum expiry is one day. Delete after the last arm in finally.
      const snapshot = await sandbox.snapshot({ expiration: 86400000 });
      return { snapshot, base, tree, dependencies, policy, env: { ...env, ...python.env } };
    },
  });
  if (!fork.snapshot) throw new Error(fork.error || 'Could not fork task');
  return fork;
}

export async function inVm(image, perform) {
  const { Sandbox } = await loadVercelSandboxSdk();
  const sandbox = await Sandbox.create({ source: { type: 'snapshot', snapshotId: image.snapshot.snapshotId },
    networkPolicy: 'deny-all', timeout: 720000, persistent: false });
  try {
    const tree = (await run(sandbox, 'git', ['rev-parse', 'HEAD^{tree}'])).trim();
    if (tree !== image.tree) throw new Error('Fork did not restore the pinned tree');
    return await perform(sandbox, image.env);
  } finally {
    await sandbox.stop();
  }
}

export async function attach(vm, image, env, bundle, mode = 'both') {
  if (bundle) {
    // Same installed dependency tree as the baseline. The new package never
    // needs the network. Refuse a dependency change instead of silently mixing.
    await vm.writeFiles([{ path: '/tmp/ae.tgz', content: bundle }]);
    const actual = (await run(vm, 'sha256sum', ['/tmp/ae.tgz'])).split(' ')[0];
    if (actual !== digest(bundle)) throw new Error('AE package transfer mismatch');
    const dir = '/vercel/runtimes/node24/lib/node_modules/@clype/ae';
    const before = JSON.parse(await run(vm, 'cat', [dir + '/package.json']));
    await run(vm, 'tar', ['xzf', '/tmp/ae.tgz', '--strip-components=1', '-C', dir], { sudo: true });
    const after = JSON.parse(await run(vm, 'cat', [dir + '/package.json']));
    if (JSON.stringify(before.dependencies) !== JSON.stringify(after.dependencies)) throw new Error('AE dependency mismatch');
    await run(vm, 'rm', ['/tmp/ae.tgz']);
  }
  const ae = async args => JSON.parse(await run(vm, 'ae', [...args, '--workspace', '/workspace', '--ae-home', '/ae-state', '--json'], { env }));
  const init = await ae(['init-repo', '--attach', mode]);
  await vm.writeFiles([{ path: path.posix.join(init.authority.directory, 'checks.yaml'), content: Buffer.from(image.policy) }]);
  await ae(['trust', 'approve']);
  await run(vm, 'git', ['add', '-A']);
  await run(vm, 'git', ['-c', 'user.name=Study', '-c', 'user.email=study@example.invalid', 'commit', '-qm', 'Attach AE']);
  return {
    head: (await run(vm, 'git', ['rev-parse', 'HEAD'])).trim(),
    projectContext: await run(vm, 'cat', ['AGENTS.md']),
  };
}
