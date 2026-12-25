import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { authorityBin } from './authority-bin.mjs';
import { runtimeHome } from './runtime-identity.mjs';
import { readSessionState } from './session-state.mjs';
import { harnessControlCommand } from './tool-payload.mjs';

function literalDecisionPipe(command, producer, argv) {
  if (!/^[ \t]*printf[ \t]+(?:'%s'|"%s"|%s)[ \t]+'[^']+'[ \t]*\|(?!\|)/.test(command)
    || producer.length !== 3 || producer[0] !== 'printf' || producer[1] !== '%s'
    || Buffer.byteLength(producer[2]) > 1024 * 1024
    || !argv.some((token, index) => token === '--file=-' || token === '--file' && argv[index + 1] === '-')) return false;
  try {
    const decision = JSON.parse(producer[2]);
    return Boolean(decision && typeof decision === 'object' && !Array.isArray(decision));
  } catch { return false; }
}

function explicitTerminalPlan(argv) {
  const boundary = argv.indexOf('--');
  const flags = boundary < 0 ? argv : argv.slice(0, boundary);
  const index = flags.findIndex(token => token === '--plan' || token.startsWith('--plan='));
  if (index < 0 || flags.slice(index + 1).some(token => token === '--plan' || token.startsWith('--plan='))) return null;
  const plan = flags[index] === '--plan' ? flags[index + 1] : flags[index].slice('--plan='.length);
  return plan && !plan.startsWith('-') ? plan : null;
}

function deliveryOperation({ command, mutation, terminalEffects, toolName, toolInput, workspace }) {
  if (mutation) return null;
  if (!command) {
    const tool = /^(?:(?:mcp__ae__|mcp_ae_|ae\/))?ae_(orient|begin|plan_new|plan_update)$/.exec(toolName)?.[1];
    if (tool === 'begin') return { operation: 'plan-new' };
    if (tool === 'plan_new' || tool === 'plan_update') return { operation: tool.replace('_', '-') };
    return tool === 'orient' && toolInput.deliver === true ? { operation: 'orient', explicitPlan: toolInput.plan } : null;
  }
  const { invocations } = terminalEffects;
  const argv = invocations.at(-1);
  if (!argv || argv.includes('--dry-run')) return null;
  const operation = harnessControlCommand(argv, workspace);
  if (operation === 'orient' && invocations.length === 1 && argv.at(argv[0] === 'ae' || argv[0] === 'harness' ? 1 : 2) === 'begin') return { operation };
  if (operation === 'plan-new' || operation === 'plan-update') {
    if (invocations.length === 1 || invocations.length === 2 && !terminalEffects.ambiguous && literalDecisionPipe(command, invocations[0], argv)) return { operation };
    return null;
  }
  return invocations.length === 1 && operation === 'orient' && argv.includes('--deliver') && argv.includes('--read')
    ? { operation, explicitPlan: explicitTerminalPlan(argv) } : null;
}

function deliveryResult(payload) {
  const result = payload.tool_result ?? payload.toolResult ?? payload.tool_response;
  const value = result?.text_result_for_llm ?? result?.textResultForLlm ?? result?.stdout ?? result?.content ?? result;
  const raw = Array.isArray(value) && value.length === 1 && value[0]?.type === 'text' ? value[0].text : value;
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > 1024 * 1024) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export async function observeDeliveryTool(payload, normalized, phase, success) {
  if (!normalized.sessionId || payload.agent_id || payload.agentId) return;
  try {
    const action = deliveryOperation(normalized);
    if (!action) return;
    const bin = authorityBin();
    if (!bin) return;
    const { observeDeliveryAction } = await import(pathToFileURL(path.resolve(path.dirname(bin), '../lib/host-delivery.mjs')).href);
    const { workspace, sessionId, command, toolInput } = normalized;
    const toolCallId = payload.tool_use_id ?? payload.toolUseId ?? payload.tool_call_id ?? payload.toolCallId;
    const timestamp = typeof payload.timestamp === 'string' ? Date.parse(payload.timestamp) : payload.timestamp;
    const eventTimestamp = Number.isSafeInteger(timestamp) ? timestamp : undefined;
    const value = phase === 'post' && success ? deliveryResult(payload) : null;
    observeDeliveryAction({ ...action, phase, workspace, sessionId, session: readSessionState(workspace), home: runtimeHome(),
      toolCallId, callSignature: command || JSON.stringify(toolInput), eventTimestamp, success, value });
  } catch (error) {
    console.error(`[harness hook] Deliver action observation unavailable: ${error.message}`);
  }
}
