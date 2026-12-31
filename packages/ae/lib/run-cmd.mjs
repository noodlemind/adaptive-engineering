import { getCommand } from './registry.mjs';

export { RUN_VERBS, foldRuns, readJournal, resolveRunId, resumePlanFor, runExitFor, runRequireArgs } from './run-handler.mjs';

// Programmatic callers need the same initialized command metadata as the CLI.
export const { handler: cmdRun, resultOf: runResultOf } = getCommand('run');
