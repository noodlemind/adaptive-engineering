import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redactSecrets, runInContainer } from '../docker/run-container.mjs';
import { runInVercelSandbox } from '../sandbox/vercel-sandbox.mjs';
import { deliveryReceipt } from './delivery-receipt.mjs';

function buildProviderEnv({ provider, auth = {} }) {
  const env = {};
  if (provider === 'github-copilot') {
    const token = auth.githubToken || process.env.COPILOT_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (token) {
      env.COPILOT_GITHUB_TOKEN = token;
      env.GH_TOKEN = token;
      env.GITHUB_TOKEN = token;
    }
  } else if (provider === 'openrouter') {
    const key = auth.openrouterApiKey || process.env.OPENROUTER_API_KEY;
    if (key) env.OPENROUTER_API_KEY = key;
  }
  return env;
}

function defaultPiAuthMount({ provider, auth = {} }) {
  if (auth.piAuthFile) return auth.piAuthFile;
  if (provider === 'github-copilot') {
    const candidate = path.join(os.homedir(), '.pi', 'agent', 'auth.json');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function isAeCommand(cmd) {
  return typeof cmd === 'string' && /(?:^|[;&|]\s*|\s)(?:ae|node\s+\S*ae\.mjs)\s+/.test(cmd);
}

export function parsePiJsonlEvents(rawText) {
  const lines = String(rawText || '').split(/\r?\n/).filter(Boolean);
  let turns = 0;
  const toolCalls = [];
  const aeCalls = [];
  const providerErrors = [];
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  let costUsd = null;
  let finalMessage = '';

  const toolResultById = new Map();

  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      turns += 1;
      const msg = event.message || {};
      const usage = msg.usage || event.usage;
      if (usage) {
        const input = Number(usage.input ?? usage.inputTokens ?? usage.prompt_tokens ?? 0);
        const output = Number(usage.output ?? usage.outputTokens ?? usage.completion_tokens ?? 0);
        const cacheRead = Number(usage.cacheRead ?? usage.cache_read_input_tokens ?? 0);
        const cacheWrite = Number(usage.cacheWrite ?? usage.cache_creation_input_tokens ?? 0);
        tokens.input += input;
        tokens.output += output;
        tokens.cacheRead += cacheRead;
        tokens.cacheWrite += cacheWrite;
        tokens.total += Number(usage.totalTokens ?? usage.total ?? (input + output + cacheRead + cacheWrite));
        if (usage.cost?.total !== undefined) {
          costUsd = (costUsd ?? 0) + Number(usage.cost.total);
        }
      }
      if (Array.isArray(msg.content)) {
        const texts = msg.content.filter(c => c.type === 'text' && typeof c.text === 'string').map(c => c.text);
        if (texts.length > 0) finalMessage = texts.join('\n');
        for (const block of msg.content) {
          if (block.type === 'toolCall' || block.type === 'tool_use') {
            const name = block.name || '';
            const args = block.arguments || block.input || {};
            const tc = { id: block.id || null, name, args };
            toolCalls.push(tc);
            const native = /^mcp__ae__(ae_\w+)$/.exec(name);
            const aeName = native?.[1] ?? (name.startsWith('ae_') ? name : null);
            if (aeName || (name === 'bash' && isAeCommand(args.command))) {
              aeCalls.push({
                id: tc.id,
                kind: aeName ? 'mcp' : 'cli',
                command: aeName || args.command,
                ...(native ? { nativeTool: name } : {}),
                args: aeName ? args : null,
                exitCode: null,
                isError: false,
                outputSnippet: '',
              });
            }
          }
        }
      }
      if (msg.stopReason === 'error' || msg.errorMessage) {
        providerErrors.push(String(msg.errorMessage || 'assistant turn error'));
      }
    } else if (event.type === 'tool_execution_end' || event.type === 'tool_result') {
      const id = event.toolCallId || event.id || null;
      const isError = Boolean(event.isError || event.result?.isError);
      const outputText = typeof event.result === 'string'
        ? event.result
        : JSON.stringify(event.result?.content ?? event.result ?? '');
      if (id) toolResultById.set(id, { isError, outputText, output: event.result?.content ?? event.result });
    } else if (event.type === 'error' || event.type === 'agent_error') {
      providerErrors.push(String(event.message || event.error || 'pi runtime error'));
    }
  }

  for (const call of aeCalls) {
    const res = call.id ? toolResultById.get(call.id) : null;
    if (res) {
      call.isError = res.isError;
      Object.assign(call, deliveryReceipt(res.output, call.nativeTool));
      call.outputSnippet = res.outputText.slice(0, 600);
      if (res.isError) call.exitCode = 1;
      else call.exitCode = 0;
    }
  }

  return { turns, toolCalls, aeCalls, tokens, costUsd, finalMessage, providerErrors };
}

function runLocalProcess({ command, cwd, env, timeoutMs }) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: { ...process.env, ...env },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout, stderr: `${stderr}\n${err.message}`, timedOut, wallMs: Date.now() - startedAt, error: err.message });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr, timedOut, wallMs: Date.now() - startedAt });
    });
  });
}

function applyInterruptMutation(workspace, interruptSpec) {
  if (!interruptSpec?.mutateFiles) return;
  for (const [rel, content] of Object.entries(interruptSpec.mutateFiles)) {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

export async function runPiDriver({
  workspace,
  aeStateDir,
  outDir,
  prompt,
  provider = 'github-copilot',
  model,
  maxSeconds = 360,
  interruptSpec = null,
  isolation = 'docker',
  imageTag = 'ae-eval-lab:latest',
  snapshotId = null,
  strictNetwork = false,
  brokerCredentials = undefined,
  repoRoot = null,
  preRunCommands = null,
  sandboxSdk = null,
  auth = {},
  attempt = 0,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const env = buildProviderEnv({ provider, auth });
  const secretValues = Object.values(env);
  const authMount = defaultPiAuthMount({ provider, auth });
  const sessionDir = path.join(outDir, 'pi-session');
  fs.mkdirSync(sessionDir, { recursive: true });
  const transcriptPath = path.join(outDir, 'transcript.jsonl');

  const execOnce = async ({ phasePrompt, sessionArgs, timeoutMs }) => {
    const args = [
      'pi',
      '--provider', provider,
      ...(model ? ['--model', model] : []),
      '--mode', 'json',
      ...sessionArgs,
      '-p', phasePrompt,
    ];
    if (isolation === 'docker') {
      return runInContainer({
        imageTag,
        workspaceDir: workspace,
        aeStateDir,
        outDir,
        command: args,
        env: { ...env, AE_HOME: '/ae-state', HARNESS_HOME: '/ae-state' },
        timeoutMs,
        authMount,
      });
    }
    return runLocalProcess({
      command: args,
      cwd: workspace,
      env: { ...env, AE_HOME: aeStateDir, HARNESS_HOME: aeStateDir },
      timeoutMs,
    });
  };

  let rawCombined = '';
  let stderrCombined = '';
  let wallMs = 0;
  let exitCode = 0;
  let interrupted = false;
  let resumed = false;

  const containerSessionDir = isolation === 'docker' || isolation === 'vercel-sandbox' ? '/eval-out/pi-session' : sessionDir;
  const sessionFile = path.join(containerSessionDir, `attempt-${attempt}.jsonl`);

  if (isolation === 'vercel-sandbox') {
    const baseArgs = ['pi', '--provider', provider, ...(model ? ['--model', model] : []), '--mode', 'json'];
    let vsbRes;
    if (!interruptSpec) {
      vsbRes = await runInVercelSandbox({
        snapshotId,
        workspaceDir: workspace,
        aeStateDir,
        outDir,
        command: [...baseArgs, '--session', sessionFile, '-p', prompt],
        env,
        timeoutMs: maxSeconds * 1000,
        authFile: authMount,
        preRunCommands,
        provider,
        strictNetwork,
        brokerCredentials,
        repoRoot,
        sdk: sandboxSdk,
      });
    } else {
      interrupted = true;
      resumed = true;
      const phase1Timeout = (interruptSpec.phase1MaxSeconds || Math.floor(maxSeconds * 0.45)) * 1000;
      const phase2Timeout = Math.max(30_000, maxSeconds * 1000 - phase1Timeout);
      vsbRes = await runInVercelSandbox({
        snapshotId,
        workspaceDir: workspace,
        aeStateDir,
        outDir,
        phases: [
          {
            command: [...baseArgs, '--session', sessionFile, '-p', interruptSpec.phase1Prompt || prompt],
            timeoutMs: phase1Timeout,
            mutateFilesAfter: interruptSpec.mutateFiles || null,
          },
          {
            command: [
              ...baseArgs,
              '--session', sessionFile,
              '--continue',
              '-p', interruptSpec.resumePrompt || 'Resume the interrupted delivery, re-check current files/specs for any changes, complete all remaining work, and re-verify on the final state.',
            ],
            timeoutMs: phase2Timeout,
          },
        ],
        env,
        timeoutMs: maxSeconds * 1000,
        authFile: authMount,
        preRunCommands,
        provider,
        strictNetwork,
        brokerCredentials,
        repoRoot,
        sdk: sandboxSdk,
      });
    }
    rawCombined = vsbRes.stdout || '';
    stderrCombined = vsbRes.stderr || '';
    wallMs = vsbRes.wallMs;
    exitCode = vsbRes.exitCode ?? (vsbRes.timedOut ? 124 : 1);
  } else if (!interruptSpec) {
    const res = await execOnce({
      phasePrompt: prompt,
      sessionArgs: ['--session', sessionFile],
      timeoutMs: maxSeconds * 1000,
    });
    rawCombined = res.stdout || '';
    stderrCombined = res.stderr || '';
    wallMs = res.wallMs;
    exitCode = res.exitCode ?? (res.timedOut ? 124 : 1);
  } else {
    interrupted = true;
    const phase1Prompt = interruptSpec.phase1Prompt || prompt;
    const phase1Timeout = (interruptSpec.phase1MaxSeconds || Math.floor(maxSeconds * 0.45)) * 1000;
    const p1 = await execOnce({
      phasePrompt: phase1Prompt,
      sessionArgs: ['--session', sessionFile],
      timeoutMs: phase1Timeout,
    });
    rawCombined += p1.stdout || '';
    stderrCombined += p1.stderr || '';
    wallMs += p1.wallMs;

    // Controller-side mutation (e.g., stale spec change between phases)
    applyInterruptMutation(workspace, interruptSpec);

    resumed = true;
    const phase2Timeout = Math.max(30_000, maxSeconds * 1000 - wallMs);
    const p2 = await execOnce({
      phasePrompt: interruptSpec.resumePrompt || 'Resume the interrupted delivery, re-check current files/specs for any changes, complete all remaining work, and re-verify on the final state.',
      sessionArgs: ['--session', sessionFile, '--continue'],
      timeoutMs: phase2Timeout,
    });
    rawCombined += `\n${p2.stdout || ''}`;
    stderrCombined += `\n${p2.stderr || ''}`;
    wallMs += p2.wallMs;
    exitCode = p2.exitCode ?? (p2.timedOut ? 124 : 1);
  }

  const cleanTranscript = redactSecrets(rawCombined, secretValues);
  const cleanStderr = redactSecrets(stderrCombined, secretValues);
  fs.writeFileSync(transcriptPath, cleanTranscript, 'utf8');

  const parsed = parsePiJsonlEvents(cleanTranscript);
  const hasTransient = parsed.providerErrors.some(e => /\b(?:429|502|503|504|529)\b|rate[_ -]?limit|ECONNRESET|ETIMEDOUT/i.test(e))
    || /\b(?:429|502|503|504|529)\b|rate[_ -]?limit/i.test(cleanStderr);

  return {
    status: hasTransient && exitCode !== 0 ? 'provider-error' : exitCode === 0 ? 'ok' : exitCode === 124 ? 'timeout' : 'error',
    exitCode,
    wallMs,
    ...parsed,
    transcriptPath,
    interrupted,
    resumed,
    stderr: cleanStderr.slice(0, 4000),
  };
}
