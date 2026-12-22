import { parsePiJsonlEvents, runPiDriver } from './pi.mjs';
import { parseOpenCodeJsonl, runOpenCodeDriver } from './opencode.mjs';
import { runMockDriver } from './mock.mjs';

const DRIVERS = Object.freeze({
  pi: runPiDriver,
  opencode: runOpenCodeDriver,
  mock: runMockDriver,
});

export const SUPPORTED_DRIVERS = Object.freeze(Object.keys(DRIVERS));

export function parseBenchmarkTranscript(driver, raw) {
  return driver === 'opencode' ? parseOpenCodeJsonl(raw) : parsePiJsonlEvents(raw);
}

export function isTransientProviderError(result) {
  if (!result) return false;
  if (result.status === 'provider-error') return true;
  const text = `${result.stderr || ''}\n${(result.providerErrors || []).join('\n')}`;
  return /\b(?:429|502|503|504|529)\b|rate[_ -]?limit|ECONNRESET|ETIMEDOUT|stream (?:closed|reset|aborted)|overloaded_error/i.test(text);
}

/**
 * Unified harness driver contract:
 *   runDriver({ driver, workspace, aeStateDir, outDir, prompt, provider, model, maxTurns, maxSeconds,
 *               interruptSpec, isolation, imageTag, auth, aeBin, mockMode, taskCase, arm })
 * Returns:
 *   { status, exitCode, wallMs, turns, toolCalls, aeCalls,
 *     tokens: { input, output, cacheRead, cacheWrite, total },
 *     costUsd, transcriptPath, finalMessage, providerErrors, interrupted, resumed }
 */
export async function runDriver(options) {
  const name = options.driver || 'mock';
  const fn = DRIVERS[name];
  if (!fn) {
    throw new Error(`Unsupported driver: ${name} (supported: ${SUPPORTED_DRIVERS.join(', ')})`);
  }
  const maxRetries = Number.isInteger(options.providerRetries) ? options.providerRetries : (name === 'mock' ? 0 : 2);
  let attempt = 0;
  while (true) {
    const result = await fn({ ...options, attempt });
    if (attempt < maxRetries && isTransientProviderError(result)) {
      attempt += 1;
      const delayMs = Math.min(30_000, 1500 * (2 ** (attempt - 1)));
      await new Promise(r => setTimeout(r, delayMs));
      continue;
    }
    return {
      driver: name,
      attempts: attempt + 1,
      status: result.status || 'ok',
      exitCode: result.exitCode ?? 0,
      wallMs: result.wallMs ?? 0,
      turns: result.turns ?? 0,
      toolCalls: result.toolCalls ?? [],
      aeCalls: result.aeCalls ?? [],
      tokens: result.tokens || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      costUsd: result.costUsd ?? null,
      transcriptPath: result.transcriptPath || null,
      finalMessage: result.finalMessage || '',
      providerErrors: result.providerErrors || [],
      interrupted: Boolean(result.interrupted),
      resumed: Boolean(result.resumed),
      stderr: result.stderr || '',
    };
  }
}
