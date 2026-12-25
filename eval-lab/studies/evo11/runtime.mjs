import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  createAgentSession, createBashToolDefinition, createEditToolDefinition, createMcpExtension,
  createReadToolDefinition, createToolSearchExtension, createWriteToolDefinition, DefaultResourceLoader,
  ModelRuntime, SessionManager, SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { DELIVERY_TOOLS } from '../../benchmarks/arms.mjs';

const workspace = '/workspace';
const provider = 'github-copilot';

function directTools(mcp) {
  return mcp === 'focused' || mcp === 'direct'
    ? DELIVERY_TOOLS.map(name => name === 'ae_plan_new' ? 'ae_begin' : name) : DELIVERY_TOOLS;
}

export function expectedTools(mcp) {
  const tools = ['bash', 'edit', 'read', 'write'];
  if (mcp) tools.push(...directTools(mcp).map(name => 'mcp__ae__' + name));
  if (mcp && mcp !== 'direct') tools.push('tool_search');
  return tools.sort();
}

export function createBudget({ maxTokens, maxTurns }) {
  if (![maxTokens, maxTurns].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid budget');
  let total = 0, turns = 0, last = 0, reason;
  return {
    get total() { return total; },
    get turns() { return turns; },
    get reason() { return reason; },
    charge(usage) {
      turns++;
      const values = ['input', 'output', 'cacheRead', 'cacheWrite'].map(key => usage?.[key]);
      last = usage?.totalTokens;
      if (Number.isSafeInteger(last) && last > 0) total += last;
      if (!values.every(n => Number.isSafeInteger(n) && n >= 0)
          || last !== values.reduce((a, b) => a + b, 0) || last <= 0) reason = 'missing-usage';
      else if (total >= maxTokens) reason = 'tokens';
      else if (turns >= maxTurns) reason = 'turns';
    },
    canRequest() {
      // Pi reports usage after a response. Reserve the previous request plus a
      // minimum response allowance. Count any overshoot and stop before its tools.
      if (!reason && turns && total + last + 1024 > maxTokens) reason = 'token-reserve';
      return !reason;
    },
  };
}

export function cleanEvent(event) {
  const { type, message, toolCallId, toolName, isError, result } = event;
  if (type === 'message_end' && message.role === 'assistant') {
    const { role, provider, model, stopReason, errorMessage, usage } = message;
    const content = message.content.flatMap(block => {
      if (block.type === 'text') return [{ type: 'text', text: block.text }];
      if (block.type === 'toolCall') return [{ type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments }];
      return [];
    });
    return { type, message: { role, provider, model, stopReason, errorMessage, usage, content } };
  }
  if (type === 'tool_execution_start') return { type, toolCallId, toolName, args: event.args };
  if (type === 'tool_execution_end') {
    const content = result?.content?.filter(c => c.type === 'text').map(c => ({ type: 'text', text: c.text }));
    return { type, toolCallId, toolName, isError, result: { content, exitCode: result?.details?.exitCode } };
  }
}

// Each exchange is handled by the installed MCP server inside the VM. No
// workstation command, file, or credential is available through this transport.
function sandboxTransport(remote) {
  const events = new EventEmitter();
  const listen = kind => fn => {
    events.on(kind, fn);
    return () => events.off(kind, fn);
  };
  let initialize, closed = false, active = false;
  return {
    onMessage: listen('message'), onClose: listen('close'), onError: listen('failure'),
    async start() {},
    async close() { closed = true; events.emit('close'); },
    async send(message, { signal } = {}) {
      if (closed) throw new Error('MCP transport closed');
      if (message.id === undefined) return;
      if (message.method === 'initialize') initialize = message;
      if (!initialize) throw new Error('MCP not initialized');
      if (active) {
        events.emit('message', { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'AE operation in progress' } });
        return;
      }
      active = true;
      try {
        const response = await remote({ name: 'mcp', initialize, message }, signal);
        if (response.id !== message.id) throw new Error('MCP response identity mismatch');
        if (!closed) events.emit('message', response);
      } finally { active = false; }
    },
  };
}

export async function startPi({ model, projectContext, mcp, remote, maxTokens, maxTurns, onEvent }) {
  const agentDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ae-pi-profile-'));
  const budget = createBudget({ maxTokens, maxTurns });
  let requests = 0;
  const dispatch = async (payload, signal) => {
    if (budget.reason) throw new Error(budget.reason);
    signal?.throwIfAborted();
    return remote(payload, signal);
  };
  let session, modelRuntime;
  const close = async () => {
    session?.dispose();
    await modelRuntime?.dispose();
    fs.rmSync(agentDir, { recursive: true, force: true });
  };
  try {
    modelRuntime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    const selected = modelRuntime.getModel(provider, model);
    if (!selected) throw new Error('Requested Copilot model unavailable');
    const settingsManager = SettingsManager.inMemory();
    settingsManager.setRetryEnabled(false);
    settingsManager.setCompactionEnabled(false);
    settingsManager.setCacheWarmingMode('off');
    const extensionFactories = [];
    if (mcp) {
      const config = { command: 'ae', args: ['mcp', 'serve', '--workspace', workspace, '--ae-home', '/ae-state'],
        exposure: mcp === 'direct' ? 'hidden' : 'deferred',
        toolExposure: Object.fromEntries(directTools(mcp).map(name => [name, 'direct'])) };
      if (mcp !== 'direct') extensionFactories.push(createToolSearchExtension());
      extensionFactories.push(createMcpExtension({
        loadConfig: () => ({ servers: [{ name: 'ae', config, source: 'sandbox', scope: 'extension' }], errors: [], autoEnableCodemode: false }),
        createTransport: () => sandboxTransport(dispatch),
        startupWaitMs: 30000, logPath: path.join(agentDir, 'mcp.log'),
      }));
    }
    const resourceLoader = new DefaultResourceLoader({
      cwd: agentDir, agentDir, settingsManager, extensionFactories,
      noContextFiles: true, noExtensions: true, noPromptTemplates: true, noSkills: true, noThemes: true,
      agentsFilesOverride: () => ({ agentsFiles: projectContext ? [{ path: workspace + '/AGENTS.md', content: projectContext }] : [] }),
    });
    await resourceLoader.reload();
    const customTools = [createReadToolDefinition, createBashToolDefinition, createEditToolDefinition, createWriteToolDefinition]
      .map(create => {
        const tool = create(workspace);
        return { ...tool, execute: (id, args, signal) => dispatch({ name: tool.name, id, args }, signal) };
      });
    const initialized = await createAgentSession({
      modelRuntime, model: selected, thinkingLevel: 'low', cwd: workspace, agentDir,
      resourceLoader, settingsManager, sessionManager: SessionManager.inMemory(workspace),
      noTools: 'builtin', customTools,
    });
    session = initialized.session;
    if (initialized.modelFallbackMessage || session.model?.provider !== provider || session.model.id !== model
        || session.thinkingLevel !== 'low' || initialized.extensionsResult.errors.length) throw new Error('Pi runtime mismatch');
    await session.bindExtensions({});
    const stream = session.agent.streamFunction;
    session.agent.streamFunction = (...args) => {
      if (!budget.canRequest()) throw new Error(budget.reason);
      requests++;
      return stream(...args);
    };
    session.subscribe(event => {
      const clean = cleanEvent(event);
      if (!clean) return;
      if (clean.type === 'message_end') {
        // Pi emits an extra zero-usage aborted message when its next stream is
        // denied locally. Never omit a request that actually reached the provider.
        if (budget.reason && requests === budget.turns && !clean.message.usage?.totalTokens) return;
        budget.charge(clean.message.usage);
        if (budget.reason && clean.message.stopReason === 'toolUse') session.agent.abort();
      }
      onEvent?.(clean);
    });
    return { session, budget, close, get requests() { return requests; } };
  } catch (error) {
    await close();
    throw error;
  }
}
