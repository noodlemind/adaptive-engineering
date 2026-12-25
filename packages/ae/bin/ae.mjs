#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { pathToFileURL } from 'node:url';
import { createStyle, keyWidthFor, EXIT } from '../lib/style.mjs';
import { dispatch as dispatchRegistered, hasCommand, describeCommand, getCommand, commandHelpRequested, compoundLineMayBeSplit, GLOBAL_FLAGS } from '../lib/registry.mjs';
import { createProcessEventRegistry, detectActor } from '../lib/event-registry.mjs';
import { parseFlags, hasFlag } from '../lib/flags.mjs';
import { applyHarnessHomeFlag, harnessGlobalHome, isImplicitNonWorkspaceCwd } from '../lib/paths.mjs';
import { createRedactor, redactedJson } from '../lib/redact.mjs';
import { readPkgVersion } from '../lib/commands.mjs';
import { newRunId, startRun, finishRun, runStatusFromReported, runStatusForExit } from '../lib/run-journal.mjs';
import { setRunContext } from '../lib/run-context.mjs';

const rawProcessArgv = process.argv.slice(2);
// This renderer only writes error blocks, which go to stderr — detect there.
const ui = createStyle({ argv: rawProcessArgv, stream: process.stderr });
// Help writes to stdout — its own capability detection.
const out = createStyle({ argv: rawProcessArgv });

const LEADING_GLOBAL_BOOLEAN_FLAGS = new Set(['--json', '--dry-run', '--verbose', '-v', '--no-color', '--no-events']);
const LEADING_GLOBAL_VALUE_FLAGS = new Set(['--workspace', '--copilot-home', '--skills-home', '--ae-home', '--harness-home', '--output']);

export function parseLeadingGlobalOptions(rawArgv = []) {
  if (!rawArgv.length) return { command: 'help', args: [], leading: [], rest: [] };
  const leading = [];
  let i = 0;
  for (; i < rawArgv.length; i++) {
    const token = rawArgv[i];
    if (token === '--') break;
    if (LEADING_GLOBAL_BOOLEAN_FLAGS.has(token)) {
      leading.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (LEADING_GLOBAL_VALUE_FLAGS.has(name)) {
      if (eq !== -1) {
        const value = token.slice(eq + 1);
        if (!value) {
          throw Object.assign(new Error(`${name} requires a value`), { code: 'E_USAGE', hint: 'ae help', exit: EXIT.usage });
        }
        leading.push(token);
      } else {
        const next = rawArgv[i + 1];
        if (next === undefined || next === '' || next.startsWith('--')) {
          throw Object.assign(new Error(`${name} requires a value`), { code: 'E_USAGE', hint: 'ae help', exit: EXIT.usage });
        }
        leading.push(token, next);
        i++;
      }
      continue;
    }
    break;
  }
  if (i >= rawArgv.length) {
    throw Object.assign(new Error('missing command after global options'), {
      code: 'E_USAGE',
      hint: 'ae --ae-home <path> <command>  or  ae config set ae.home <path> (to set default globally; see: ae help --ae-home)',
      exit: EXIT.usage,
    });
  }
  const command = rawArgv[i];
  const rest = rawArgv.slice(i + 1);
  const sep = rest.indexOf('--');
  const beforeSep = sep === -1 ? rest : rest.slice(0, sep);
  const fromSep = sep === -1 ? [] : rest.slice(sep);
  let posCount = 0;
  while (posCount < beforeSep.length && (!beforeSep[posCount].startsWith('-') || beforeSep[posCount] === '-')) {
    posCount++;
  }
  const args = [...beforeSep.slice(0, posCount), ...leading, ...beforeSep.slice(posCount), ...fromSep];
  return { command, args, leading, rest };
}

export const HELP_COMMAND_ORDER = [
  'host', 'mcp', 'install', 'upgrade', 'doctor', 'inventory', 'status', 'uninstall',
  'init-repo', 'prepare', 'migrate', 'index', 'plan-new', 'plan-update', 'worktree', 'route', 'config',
  'trust', 'resources', 'api', 'begin', 'review', 'finish', 'graph', 'formal',
    'orient', 'gate', 'verify', 'checks', 'exec', 'bash', 'validate-plan', 'compound', 'recall', 'get', 'edit', 'write', 'apply', 'todo', 'undo', 'search', 'lookup', 'tree', 'run', 'inspect', 'events', 'report',
  'knowledge', 'kb', 'consolidate', 'remember', 'correct', 'learning', 'learnings', 'eval-knowledge',
  'resolve',
];

const GLOBAL_OPTIONS = [
  ['--version, -V', 'print the package version and exit'],
  ['--help, -h', 'usage for ae, or for one command: ae <command> --help'],
  ['--json', 'JSON output for machine readers'],
  ['--dry-run', 'print actions without writing'],
  ['--verbose, -v', 'full detail: per-file logging, all checks, unclamped hints'],
  ['--no-color', 'plain ascii output (also honors NO_COLOR; auto when piped)'],
  ['--workspace <path>', 'repo root (default: cwd)'],
  ['--copilot-home <path>', 'override ~/.copilot'],
  ['--skills-home <path>', 'select native skills independently from host configuration'],
  ['--ae-home <path>', 'select the AE state directory; --harness-home remains supported'],
  ['--no-events', 'do not write any local record: .harness/events.jsonl or runs.jsonl'],
];

function orderedCommandEntries() {
  return HELP_COMMAND_ORDER.map((name) => describeCommand(name)).filter(Boolean);
}

/** Bucket ordered entries by group, preserving first-seen group order and
 * within-group order — reproduces the retired CATALOG's exact grouping
 * without a second, separately-maintained group->commands map. */
function groupedForHelp() {
  const groups = [];
  const byGroup = new Map();
  for (const entry of orderedCommandEntries()) {
    let bucket = byGroup.get(entry.group);
    if (!bucket) {
      bucket = [];
      byGroup.set(entry.group, bucket);
      groups.push({ group: entry.group, commands: bucket });
    }
    bucket.push(entry);
  }
  return groups;
}

function renderHelp() {
  const lines = [];
  lines.push(`ae ${out.paint('muted', '— Adaptive Engineering')}`);
  lines.push(out.paint('muted', 'Choose a host: ae host list · ae host setup --host <id>'));
  lines.push('');
  lines.push(`Usage: ae ${out.paint('muted', '[global options] <command> [options]')}`);
  lines.push('');
  const groups = groupedForHelp();
  const keyWidth = keyWidthFor([...groups.map((g) => g.group), 'options'], 8);
  for (const { group, commands } of groups) {
    lines.push(
      out.line({ key: group, value: commands.map((c) => c.name).join(' · '), keyWidth })
    );
  }
  lines.push(
    out.line({
      key: 'options',
      value: GLOBAL_OPTIONS.map(([o]) => o.split(/[, ]/)[0]).join(' · '),
      keyWidth,
    })
  );
  lines.push('');
  lines.push(out.paint('muted', `${out.arrow} ae help <command>   job, usage, and options for one command`));
  lines.push(out.paint('muted', `${out.arrow} docs   README.md · docs/getting-started.md`));
  return lines.join('\n');
}

function renderGlobalOptionsHelp() {
  const lines = [];
  lines.push(`options ${out.paint('muted', '— global options for ae')}`);
  lines.push('');
  lines.push(`Usage: ae ${out.paint('muted', '[global options] <command> [options]')}`);
  lines.push('');
  const optWidth = Math.max(...GLOBAL_OPTIONS.map(([o]) => o.length));
  for (const [opt, desc] of GLOBAL_OPTIONS) {
    lines.push(`  ${opt.padEnd(optWidth)}  ${out.paint('muted', desc)}`);
  }
  lines.push('');
  lines.push(out.paint('muted', `${out.arrow} ae help <option>   details for one option (e.g. ae help --ae-home)`));
  return lines.join('\n');
}

function findGlobalOptionDoc(topic) {
  if (topic === '--harness-home') {
    return ['--ae-home <path> (alias: --harness-home)', 'select the AE state directory; --harness-home remains supported', '--ae-home'];
  }
  for (const [label, desc] of GLOBAL_OPTIONS) {
    const names = label.split(/[, ]+/).filter(token => token.startsWith('-'));
    if (names.includes(topic)) return [label, desc, names[0]];
  }
  return null;
}

function renderGlobalOptionHelp(topic) {
  if (topic === 'options') return renderGlobalOptionsHelp();
  const match = findGlobalOptionDoc(topic);
  if (!match) return null;
  const [label, desc, primary] = match;
  const lines = [];
  lines.push(`${label} ${out.paint('muted', `— ${desc}`)}`);
  lines.push('');
  if (primary === '--ae-home') {
    lines.push(`Usage: ae --ae-home <path> <command> [options]`);
    lines.push(`   or: ae <command> --ae-home <path> [options]`);
    lines.push('');
    lines.push(out.paint('muted', '  --ae-home is a global option, not a standalone command.'));
    lines.push(out.paint('muted', '  Quote paths containing spaces (e.g. \'.../OneDrive - Org/ae-home\').'));
    lines.push('');
    lines.push('Set default globally (no flag needed on future commands):');
    lines.push(`  ae config set ae.home '/path/to/ae-home'`);
    lines.push(`  ae config unset ae.home`);
    lines.push('');
    lines.push('Or override for one command / shell session:');
    lines.push(`  ae --ae-home '/path/to/ae-home' doctor`);
    lines.push(`  export AE_HOME='/path/to/ae-home'`);
  } else {
    lines.push(`Usage: ae [global options] <command> [options]`);
    lines.push('');
    lines.push(`  ${label}`);
  }
  lines.push('');
  lines.push(out.paint('muted', `${out.arrow} ae help options   all global options`));
  lines.push(out.paint('muted', `${out.arrow} ae help           command summary`));
  return lines.join('\n');
}

function renderCommandHelp(name) {
  const c = describeCommand(name);
  if (!c) return null;
  const lines = [];
  lines.push(`${c.name} ${out.paint('muted', `— ${c.summary}`)}`);
  lines.push('');
  lines.push(`Usage: ae ${c.name}${c.usage ? ` ${out.paint('muted', c.usage)}` : ''}`);
  if (c.options.length) {
    lines.push('');
    const optWidth = Math.max(...c.options.map(([o]) => o.length));
    for (const [opt, desc] of c.options) {
      lines.push(`  ${opt.padEnd(optWidth)}  ${out.paint('muted', desc)}`);
    }
  }
  lines.push('');
  lines.push(out.paint('muted', `${out.arrow} global options   ae help`));
  return lines.join('\n');
}

function emitError({ code, message, fix, exit }, rawArgv = rawProcessArgv) {
  if (hasFlag(rawArgv, '--json')) {
    console.error(redactedJson({ ok: false, error: { code, message, hint: fix, exit } }));
  } else {
    const { redactText } = createRedactor();
    for (const l of ui.errorBlock({ code, message: redactText(message), fix: redactText(fix), exit })) console.error(l);
  }
}

const OUTPUT_LANES = { 'json-envelope': 'json', agent: 'agent', jsonl: 'jsonl' };

function extractOutputLane(rawArgs, entry = null) {
  // The value of a literal-valued flag (such as --evidence-quote) is never a
  // flag, whatever it looks like, as validateArgs and commandHelpRequested read it.
  const literal = new Set((entry?.args?.flags || []).filter(flag => flag.valueIsLiteral === true).flatMap(flag => [flag.name, ...(flag.aliases || [])]));
  let idx = -1;
  for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--') break; // literal-argument boundary — nothing past this is a flag
    if (literal.has(rawArgs[i])) { i++; continue; }
    if (rawArgs[i] === '--output' || rawArgs[i].startsWith('--output=')) {
      idx = i;
      break;
    }
  }
  if (idx === -1) return { args: rawArgs, output: 'ledger' };

  const token = rawArgs[idx];
  const eq = token.indexOf('=');
  const hasInlineValue = eq !== -1;
  const value = hasInlineValue ? token.slice(eq + 1) : rawArgs[idx + 1];
  const consumed = hasInlineValue ? 1 : 2;
  const lane = OUTPUT_LANES[value];
  if (!lane) {
    // Under the same rule as an unknown flag, the value is not echoed when it
    // may be a fragment of an unquoted evidence line.
    const evidence = entry?.name === 'compound' && compoundLineMayBeSplit(rawArgs);
    const shown = value === undefined ? '(missing)' : evidence ? 'not a known lane' : JSON.stringify(value);
    throw Object.assign(new Error(`invalid --output: ${shown} — must be json-envelope, agent, or jsonl`), {
      code: 'E_USAGE',
      hint: 'ae help',
      exit: EXIT.usage,
    });
  }
  return { args: [...rawArgs.slice(0, idx), ...rawArgs.slice(idx + consumed)], output: lane };
}

function shouldSkipRunJournal(flags) {
  return Boolean(flags.dryRun || flags.noEvents || process.env.HARNESS_NO_EVENTS === '1');
}

function helpTopicFrom(rest, valuedFlags) {
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === '--') break;
    if (!token.startsWith('-')) return token;
    if (!token.includes('=') && valuedFlags.has(token)) {
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('-')) i++;
    }
  }
  for (const token of rest) {
    if (token === '--') break;
    if (token === '--no-color') continue;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (findGlobalOptionDoc(name)) return name;
  }
  return null;
}

export async function main() {
  let code = 0;
  let command = null;
  let runId = null;
  let runStartedAt = null;
  let runWorkspacePath = null;
  let runJournalFlags = null;
  let runOpened = false;
  // What the command said happened, if it said. Preferred over the exit map.
  let reportedStatus = null;
  try {
    const parsed = parseLeadingGlobalOptions(rawProcessArgv);
    command = parsed.command;
    const args = parsed.args;
    const valuedFlags = new Set([...GLOBAL_FLAGS, ...(getCommand(command)?.args?.flags || [])]
      .filter(flag => flag.type !== 'boolean').flatMap(flag => [flag.name, ...(flag.aliases || [])]));
    if (command === '--version' || command === '-V') {
      console.log(readPkgVersion());
    } else if (command === 'help' || command === '--help' || command === '-h') {
      const globalValued = new Set(GLOBAL_FLAGS.filter(flag => flag.type !== 'boolean').flatMap(flag => [flag.name, ...(flag.aliases || [])]));
      const topic = helpTopicFrom(parsed.rest, globalValued);
      if (topic) {
        const detail = renderCommandHelp(topic) || renderGlobalOptionHelp(topic);
        if (detail) {
          console.log(detail);
        } else {
          emitError({
            code: 'E_USAGE',
            message: `unknown command: ${topic}`,
            fix: 'ae help',
            exit: EXIT.usage,
          });
          code = EXIT.usage;
        }
      } else {
        console.log(renderHelp());
      }
    } else if (hasCommand(command) && commandHelpRequested(args, getCommand(command))) {
      console.log(renderCommandHelp(command));
    } else if (hasCommand(command)) {
      applyHarnessHomeFlag(args, { valueFlags: valuedFlags });
      // Apply the new shared skill-root binding once; legacy command parsers need
      // not interpret a host setup flag as a positional query or primitive name.
      if (!['host', 'mcp'].includes(command)) for (let i = 0; i < args.length; i++) {
        if (args[i] === '--') break;
        if (args[i] === '--skills-home') { args.splice(i, 2); i--; }
        else if (args[i].startsWith('--skills-home=')) { args.splice(i, 1); i--; }
        else if (!args[i].includes('=') && valuedFlags.has(args[i])) i++;
      }
      const { args: laneArgs, output } = extractOutputLane(args, getCommand(command));
      const runFlags = parseFlags(args);
      const executionWorkspace = path.resolve(runFlags.workspace);
      const runWorkspace = executionWorkspace;
      const skipWorkspaceEvents = (command === 'migrate' && Boolean(runFlags.fromHome))
        || (!runFlags.workspaceExplicit && isImplicitNonWorkspaceCwd(runWorkspace, path.resolve(runFlags.harnessHome || harnessGlobalHome())));
      const journaling = getCommand(command)?.workspaceJournal !== false && !shouldSkipRunJournal(runFlags) && !skipWorkspaceEvents;
      runId = newRunId();
      runStartedAt = Date.now();
      setRunContext({ run: runId, actor: detectActor() });
      runWorkspacePath = runWorkspace;
      runJournalFlags = runFlags;
      const openRun = () => {
        if (!journaling || runOpened) return;
        runOpened = true;
        startRun(runWorkspace, {
          run: runId,
          command,
                    argv: getCommand(command)?.journalArgv?.(laneArgs) ?? laneArgs,
                    plan: command === 'run' ? null : (runFlags.plan || null),
          host: process.env.HARNESS_HOST || 'harness-cli',
          actor: detectActor(),
          harnessVersion: readPkgVersion(),
          // So run retention resolves the same configuration event retention does.
          flags: runFlags,
        });
      };
      const events = skipWorkspaceEvents ? null : createProcessEventRegistry(args, runId, { recordWorkspace: runWorkspace });
      let signal;
      if (['verify', 'exec', 'bash', 'checks'].includes(command)) {
        const controller = new AbortController();
        process.once('SIGINT', () => controller.abort());
        signal = controller.signal;
      }
      code = await dispatchRegistered([command, ...laneArgs], {
        style: out,
        output,
        events,
        signal,
        onRunStart: openRun,
                reportStatus: (status) => { reportedStatus = status; },
      });
    } else {
      emitError({
        code: 'E_USAGE',
        message: `unknown command: ${command}`,
        fix: 'ae help',
        exit: EXIT.usage,
      });
      code = EXIT.usage;
    }
  } catch (err) {
    const exit = Number.isInteger(err.exit) ? err.exit : 1;
    emitError({ code: err.code || 'E_UNEXPECTED', message: err.message, fix: err.hint, exit });
    if (process.env.HARNESS_DEBUG) {
      const { redactText } = createRedactor();
      console.error(redactText(inspect(err)));
    }
    code = exit;
  }
    if (runOpened && runId && runWorkspacePath && !shouldSkipRunJournal(runJournalFlags || {})) {
    try {
      finishRun(runWorkspacePath, {
        run: runId,
        status: runStatusFromReported(reportedStatus) ?? runStatusForExit(code),
        exitCode: code,
        durationMs: runStartedAt === null ? null : Date.now() - runStartedAt,
        plan: command === 'run' ? null : (runJournalFlags?.plan || null),
        flags: runJournalFlags || {},
      });
    } catch {
      /* the command's outcome matters more than the bookkeeping */
    }
  }
    await flushStreams();
  process.exit(code);
}

/** Resolve once a writable stream's buffered bytes have been handed to the OS
 * — the reliable "drained" signal to wait on before a hard process.exit. */
function flushStream(stream) {
  return new Promise((resolve) => {
    if (!stream || typeof stream.write !== 'function' || stream.writableLength === 0) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    // The empty-write callback fires after the preceding buffered bytes flush.
    try {
      stream.write('', finish);
    } catch {
      finish();
      return;
    }
    const t = setTimeout(finish, 2000);
    t.unref?.();
  });
}

function flushStreams() {
  return Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main();
}
