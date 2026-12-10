import path from 'node:path';
import { parseFlags } from './flags.mjs';
import { detectFormalTools } from './formal/detect.mjs';
import { scanFormalAntiCheat } from './formal/anti-cheat.mjs';
import { runFormalStatechart } from './formal/statechart.mjs';
import { inspectFormalChecks } from './formal/status.mjs';
import { positionalsOf } from './positionals.mjs';
import { redactedJson } from './redact.mjs';
import { createStyle, EXIT, keyWidthFor } from './style.mjs';

const ui = createStyle({ argv: process.argv.slice(2) });

export const FORMAL_VERBS = Object.freeze(['detect', 'status', 'statechart', 'audit']);

const FORMAL_LOCAL_VALUE_FLAGS = new Set([
  '--spec', '--config', '--view', '--out', '--max-states', '--tool',
]);

const FORMAL_VALUE_FLAGS = new Set([
  ...FORMAL_LOCAL_VALUE_FLAGS,
  '--workspace', '--copilot-home', '--skills-home', '--ae-home', '--harness-home', '--output',
]);

function usageError(message, hint = 'ae help formal') {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function scanFormalArgv(argv) {
  const boundary = argv.indexOf('--');
  const scan = boundary === -1 ? argv : argv.slice(0, boundary);
  const single = {};
  for (let i = 0; i < scan.length; i++) {
    const token = scan[i];
    if (typeof token !== 'string' || !token.startsWith('-') || token === '-') continue;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (FORMAL_LOCAL_VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? scan[i + 1] : token.slice(eq + 1);
      if (!value || value === '--' || (eq === -1 && value.startsWith('-'))) {
        throw usageError(`missing value for ${name}`, `provide a value after ${name}`);
      }
      single[name] = value;
      if (eq === -1) i += 1;
    } else if (FORMAL_VALUE_FLAGS.has(name) && eq === -1 && scan[i + 1] !== undefined && scan[i + 1] !== '--') {
      i += 1;
    }
  }
  let maxStates = 500;
  if (single['--max-states'] !== undefined) {
    if (!/^\d+$/.test(single['--max-states'])) {
      throw usageError(`invalid --max-states: ${JSON.stringify(single['--max-states'])}`, 'must be an integer >= 1');
    }
    maxStates = Number(single['--max-states']);
    if (!Number.isSafeInteger(maxStates) || maxStates < 1) {
      throw usageError(`invalid --max-states: ${JSON.stringify(single['--max-states'])}`, 'must be an integer >= 1');
    }
  }
  return {
    spec: single['--spec'] || null,
    config: single['--config'] || null,
    view: single['--view'] || null,
    out: single['--out'] || null,
    maxStates,
    tool: single['--tool'] || null,
  };
}

export async function formalResultOf(argv) {
  const flags = parseFlags(argv);
  const local = scanFormalArgv(argv);
  const positionals = positionalsOf(argv, { limit: 3, extra: FORMAL_VALUE_FLAGS });
  const verb = positionals[0] || 'status';
  if (!FORMAL_VERBS.includes(verb)) {
    throw usageError(`unknown formal verb: ${verb}`, `one of ${FORMAL_VERBS.join(', ')}`);
  }

  const workspace = path.resolve(flags.workspace);
  const home = flags.harnessHome || flags.home;

  if (verb === 'detect') {
    return { schema: 1, verb, ...detectFormalTools() };
  }

  if (verb === 'status') {
    return { schema: 1, verb, ...inspectFormalChecks({ workspace, home }) };
  }

  if (verb === 'audit') {
    const specPath = local.spec || positionals[1] || null;
    if (!specPath) throw usageError('formal audit requires --spec <repo-relative-path>');
    const antiCheat = scanFormalAntiCheat({ workspace, specPath, tool: local.tool });
    return { schema: 1, verb, ...antiCheat };
  }

  const specPath = local.spec || positionals[1] || null;
  if (!specPath) throw usageError('formal statechart requires <spec.tla> or --spec <spec.tla>');
  return {
    verb,
    ...(await runFormalStatechart({
      workspace,
      specPath,
      configPath: local.config,
      viewPath: local.view,
      outDir: local.out,
      maxStates: local.maxStates,
    })),
  };
}

export async function cmdFormal(argv) {
  const flags = parseFlags(argv);
  const result = await formalResultOf(argv);
  if (flags.json) {
    console.log(redactedJson(result));
    if (result.verb === 'audit' && !result.passed) return 1;
    if (result.verb === 'statechart' && result.ok === false) return 1;
    return 0;
  }

  if (result.verb === 'detect') {
    const w = keyWidthFor(['Available', 'Missing']);
    console.log(`${ui.key('Available', w)} ${result.available.length ? result.available.join(', ') : '(none)'}`);
    console.log(`${ui.key('Missing', w)} ${result.missing.length ? result.missing.join(', ') : '(none)'}`);
    return 0;
  }

  if (result.verb === 'status') {
    console.log(`Formal checks: ${result.total} (${result.staleCount} stale/missing)`);
    for (const item of result.checks) {
      const mark = item.status === 'in-sync' ? ui.ok(item.status) : ui.warn(item.status);
      console.log(`- ${item.id} [${item.tool || 'formal'}] ${mark}: ${item.reason}`);
    }
    return 0;
  }

  if (result.verb === 'audit') {
    if (result.passed) {
      console.log(`${ui.ok('formal anti-cheat passed')} (${result.spec || result.tool || 'formal'})`);
      return 0;
    }
    console.log(`${ui.err('formal anti-cheat failed')}:`);
    for (const f of result.findings) console.log(`- ${f.code}: ${f.message}`);
    return 1;
  }

  if (result.code === 'E_TOOL_MISSING') {
    console.log(`${ui.warn('TLC unavailable')}: ${result.message}`);
    console.log(`Hint: ${result.installHint}`);
    return 1;
  }
  console.log(`Statechart (${result.ok ? ui.ok('passed') : ui.err('failed')}): states=${result.chartStateCount}, transitions=${result.chartTransitionCount}`);
  if (result.chartMmd) console.log(`\n${result.chartMmd}`);
  return result.ok ? 0 : 1;
}
