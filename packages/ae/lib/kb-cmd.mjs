import path from 'node:path';
import { parseFlags } from './flags.mjs';
import { readBoundedInput, readFileNoFollow } from './fs-safe.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { positionalsOf } from './positionals.mjs';
import { redactedJson } from './redact.mjs';
import { repoKbDelta, showRepoKb, syncRepoKb } from './repo-kb.mjs';
import { createStyle, EXIT, keyWidthFor } from './style.mjs';

const ui = createStyle({ argv: process.argv.slice(2) });

export const KB_VERBS = Object.freeze(['status', 'delta', 'show', 'sync']);

const KB_VALUE_FLAGS = new Set([
  '--section', '--file',
  '--workspace', '--copilot-home', '--skills-home', '--ae-home', '--harness-home', '--output',
]);

function usageError(message, hint = 'ae help kb') {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: EXIT.usage, hint });
}

function scanKbArgv(argv) {
  const boundary = argv.indexOf('--');
  const scan = boundary === -1 ? argv : argv.slice(0, boundary);
  let section = null;
  for (let i = 0; i < scan.length; i++) {
    const token = scan[i];
    if (typeof token !== 'string' || !token.startsWith('-') || token === '-') continue;
    const eq = token.indexOf('=');
    const name = eq === -1 ? token : token.slice(0, eq);
    if (name === '--section') {
      const value = eq === -1 ? scan[i + 1] : token.slice(eq + 1);
      if (!value || value === '--' || (eq === -1 && value.startsWith('-'))) {
        throw usageError('missing value for --section', 'provide a Repo KB section name after --section');
      }
      section = value;
      if (eq === -1) i += 1;
    } else if (KB_VALUE_FLAGS.has(name) && eq === -1 && scan[i + 1] !== undefined && scan[i + 1] !== '--') {
      i += 1;
    }
  }
  return { section };
}

function readSyncInput(workspace, fileFlag) {
  if (!fileFlag) {
    throw usageError('kb sync requires --file - (stdin JSON/Markdown) or --file <path>');
  }
  let raw;
  if (fileFlag === '-') {
    raw = readBoundedInput(0, { maxBytes: 1024 * 1024 });
  } else {
    const full = path.resolve(workspace, fileFlag);
    raw = readFileNoFollow(full, { root: workspace, maxBytes: 1024 * 1024 });
  }
  if (raw === null) {
    throw usageError('KB sync input is missing, unsafe, unreadable, or exceeds 1 MiB');
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      throw usageError('KB sync JSON payload is malformed');
    }
  }
  return { content: raw };
}

export async function kbResultOf(argv) {
  const flags = parseFlags(argv);
  const local = scanKbArgv(argv);
  const positionals = positionalsOf(argv, { limit: 3, extra: KB_VALUE_FLAGS });
  const verb = positionals[0] || 'status';
  if (!KB_VERBS.includes(verb)) {
    throw usageError(`unknown kb verb: ${verb}`, `one of ${KB_VERBS.join(', ')}`);
  }

  const workspace = path.resolve(flags.workspace);
  const home = flags.harnessHome || flags.home;
  const copilotHome = resolveCopilotHome(flags.copilotHome);
  const section = local.section || positionals[1] || null;

  if (verb === 'status' || verb === 'delta') {
    return { schema: 1, verb, ...repoKbDelta({ workspace, home, copilotHome }) };
  }

  if (verb === 'show') {
    return { schema: 1, verb, ...showRepoKb({ workspace, home, copilotHome, section }) };
  }

  const fileFlag = flags.files?.[0] || null;
  const payload = readSyncInput(workspace, fileFlag);
  const result = syncRepoKb({
    workspace,
    home,
    copilotHome,
    section: payload.section ?? section,
    content: payload.content ?? null,
    sections: payload.sections ?? null,
    summary: payload.summary ?? null,
    knownGaps: payload.knownGaps ?? payload.known_gaps ?? null,
  });
  return { schema: 1, verb, ...result };
}

export async function cmdKb(argv) {
  const flags = parseFlags(argv);
  const result = await kbResultOf(argv);
  if (flags.json) {
    console.log(redactedJson(result));
    return 0;
  }

  if (result.verb === 'sync') {
    console.log(`${ui.ok('repo-kb synced')} (${result.backend}) head=${result.syncCommit || 'unborn'}`);
    console.log(`sections: ${result.sections.join(', ')}`);
    return 0;
  }

  if (result.verb === 'show') {
    console.log(`Repo KB (${result.delta.backend}) — ${result.count} section(s)`);
    for (const doc of result.docs) {
      console.log(`\n=== ${doc.section} (${doc.target}) ===`);
      console.log(doc.framedPreview);
    }
    return 0;
  }

  const w = keyWidthFor(['Initialized', 'Backend', 'Sync Commit', 'Head Commit', 'Delta', 'Stale Formal', 'Sections']);
  console.log(`${ui.key('Initialized', w)} ${result.initialized ? 'yes' : 'no'}`);
  console.log(`${ui.key('Backend', w)} ${result.backend}${result.notebook ? ` (${result.notebook})` : ''}`);
  console.log(`${ui.key('Sync Commit', w)} ${result.syncCommit || '(none)'}`);
  console.log(`${ui.key('Head Commit', w)} ${result.headCommit || '(none)'}`);
  if (result.commitsSinceSync !== null) {
    console.log(`${ui.key('Delta', w)} ${result.commitsSinceSync} commits (${result.mergesSinceSync ?? 0} merges), ${result.totalChangedFiles} files changed`);
  }
  console.log(`${ui.key('Stale Formal', w)} ${result.staleFormalChecks?.length || 0}`);
  console.log(`${ui.key('Sections', w)} ${result.sections.length ? result.sections.join(', ') : '(none)'}`);
  return 0;
}
