import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redactSecrets, runInContainer } from '../docker/run-container.mjs';
import { runInVercelSandbox } from '../sandbox/vercel-sandbox.mjs';
import { deliveryReceipt } from './delivery-receipt.mjs';

function buildEnv({ provider, auth = {} }) {
  const env = {};
  if (provider === 'github-copilot') {
    const token = auth.githubToken || process.env.COPILOT_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (token) {
      env.COPILOT_GITHUB_TOKEN = token;
      env.GH_TOKEN = token;
    }
  } else if (provider === 'openrouter') {
    const key = auth.openrouterApiKey || process.env.OPENROUTER_API_KEY;
    if (key) env.OPENROUTER_API_KEY = key;
  }
  return env;
}

export function parseOpenCodeJsonl(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).filter(Boolean);
  let turns = 0;
  const toolCalls = [];
  const aeCalls = [];
  const providerErrors = [];
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let finalMessage = '';

  for (const line of lines) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type === 'text' && ev.part?.text) {
      finalMessage = ev.part.text;
    } else if (ev.type === 'step_finish') {
      turns += 1;
      const t = ev.part?.tokens;
      if (t) {
        tokens.input += Number(t.input || 0);
        tokens.output += Number(t.output || 0);
        tokens.cacheRead += Number(t.cache?.read || 0);
        tokens.cacheWrite += Number(t.cache?.write || 0);
        tokens.total += Number(t.input || 0) + Number(t.output || 0) + Number(t.cache?.read || 0) + Number(t.cache?.write || 0);
      }
    } else if (ev.type === 'tool_use') {
      const name = ev.part?.tool || '';
      const input = ev.part?.state?.input || {};
      const status = ev.part?.state?.status;
      toolCalls.push({ name, args: input, status });
      const cmd = typeof input.command === 'string' ? input.command : '';
      if (name.startsWith('ae_') || /(?:^|\s)ae\s+/.test(cmd)) {
        const exit = ev.part?.state?.metadata?.exit;
        const exitCode = status === 'error' ? 1 : status !== 'completed' ? null
          : Number.isInteger(exit) ? exit : name.startsWith('ae_') ? 0 : null;
        aeCalls.push({
          kind: name.startsWith('ae_') ? 'mcp' : 'cli',
          command: name.startsWith('ae_') ? name : cmd,
          args: name.startsWith('ae_') ? input : null,
          isError: exitCode !== null && exitCode !== 0,
          exitCode,
          outputSnippet: String(ev.part?.state?.output || '').slice(0, 600),
          ...deliveryReceipt(ev.part?.state?.output),
        });
      }
    } else if (ev.type === 'error') {
      providerErrors.push(String(ev.error?.message || ev.message || 'opencode error'));
    }
  }
  return { turns, toolCalls, aeCalls, tokens, costUsd: null, finalMessage, providerErrors };
}

/**
 * Secondary cross-harness driver (OpenCode CLI headless JSON mode).
 * Used for Phase 3 cross-harness transfer verification against the same AE-attached repo.
 */
export async function runOpenCodeDriver({
  workspace,
  aeStateDir,
  outDir,
  prompt,
  provider = 'openrouter',
  model,
  maxSeconds = 360,
  isolation = 'local',
  imageTag = 'ae-eval-lab:latest',
  snapshotId = null,
  strictNetwork = false,
  brokerCredentials = undefined,
  repoRoot = null,
  sandboxSdk = null,
  auth = {},
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const env = buildEnv({ provider, auth });
  const secretValues = Object.values(env);
  const fullModel = model ? (model.includes('/') ? model : `${provider}/${model}`) : undefined;
  const cmd = ['opencode', 'run', '--format', 'json', ...(fullModel ? ['--model', fullModel] : []), prompt];

  let res;
  if (isolation === 'vercel-sandbox') {
    res = await runInVercelSandbox({
      snapshotId,
      workspaceDir: workspace,
      aeStateDir,
      outDir,
      command: cmd,
      env,
      timeoutMs: maxSeconds * 1000,
      provider,
      strictNetwork,
      brokerCredentials,
      repoRoot,
      sdk: sandboxSdk,
    });
  } else if (isolation === 'docker') {
    res = await runInContainer({
      imageTag,
      workspaceDir: workspace,
      aeStateDir,
      outDir,
      command: cmd,
      env: { ...env, AE_HOME: '/ae-state', HARNESS_HOME: '/ae-state' },
      timeoutMs: maxSeconds * 1000,
    });
  } else {
    res = await new Promise(resolve => {
      const startedAt = Date.now();
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const child = spawn(cmd[0], cmd.slice(1), {
        cwd: workspace,
        env: { ...process.env, ...env, AE_HOME: aeStateDir, HARNESS_HOME: aeStateDir },
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const timer = setTimeout(() => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
      }, maxSeconds * 1000);
      child.stdout.on('data', d => { stdout += d.toString('utf8'); });
      child.stderr.on('data', d => { stderr += d.toString('utf8'); });
      child.on('error', err => {
        clearTimeout(timer);
        resolve({ exitCode: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut, wallMs: Date.now() - startedAt });
      });
      child.on('close', code => {
        clearTimeout(timer);
        resolve({ exitCode: code, stdout, stderr, timedOut, wallMs: Date.now() - startedAt });
      });
    });
  }

  const transcriptPath = path.join(outDir, 'transcript.jsonl');
  const cleanTranscript = redactSecrets(res.stdout || '', secretValues);
  const cleanStderr = redactSecrets(res.stderr || '', secretValues);
  fs.writeFileSync(transcriptPath, cleanTranscript, 'utf8');
  const parsed = parseOpenCodeJsonl(cleanTranscript);
  const exitCode = res.exitCode ?? (res.timedOut ? 124 : 1);

  return {
    status: exitCode === 0 ? 'ok' : exitCode === 124 ? 'timeout' : 'error',
    exitCode,
    wallMs: res.wallMs,
    ...parsed,
    transcriptPath,
    interrupted: false,
    resumed: false,
    stderr: cleanStderr.slice(0, 4000),
  };
}
