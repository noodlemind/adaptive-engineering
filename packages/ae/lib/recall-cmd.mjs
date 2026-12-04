import { rankRecall, findMatchingPlans, loadManifest } from './recall-rank.mjs';
import { parseQueryFromArgv } from './argv.mjs';
import { redactRecallEntry, redactSecrets } from './secret-scan.mjs';
import { rankLearnings } from './knowledge/retrieve.mjs';
import { readStoreConfig } from './knowledge/store.mjs';
import { invalidMemoryScope, MEMORY_SCOPE_ERROR, rankPersonalMemories } from './knowledge/personal-memory.mjs';

function scopeUsage(message) {
  return Object.assign(new Error(message), { code: 'E_USAGE', exit: 2 });
}

function recallScoped({ query, workspace, home, flags }) {
  const { scope, minScore = 0.15 } = flags;
  const limit = Math.min(20, Math.max(1, flags.limit || 3));
  if (flags.collection) throw scopeUsage('--collection applies to unscoped knowledge recall');
  if (scope === 'personal') {
    if (flags.includePlans) throw scopeUsage('--include-plans applies to workspace knowledge');
    return rankPersonalMemories({ query, workspace, home, limit, minScore });
  }
  const { mode } = readStoreConfig(workspace, { home });
  if (mode === 'off' || mode === 'capture-only') return [];
  return rankLearnings({
    workspace, query, limit, home, includeSource: true, goldenOnly: true,
    include: learning => learning.fm.status !== 'provisional',
  })
    .filter(row => row.score >= minScore)
    .map(row => ({
      docid: row.id, path: row.file, title: row.trigger, summary: row.claimLine, scope: 'workspace',
      kind: 'learning', ranker: 'overlap', score: row.score,
      ...(row.advisory ? { authority: 'advisory' } : {}),
    }));
}

export function runRecall({ workspace, copilotHome, flags, argv }) {
  const query = parseQueryFromArgv(argv, flags);
  if (!query) {
    throw new Error('recall requires a query string, e.g. ae recall "orders timeout"');
  }

  const home = flags.harnessHome || flags.home;
  if (invalidMemoryScope(flags.scope)) throw scopeUsage(MEMORY_SCOPE_ERROR);
  if (flags.scope) {
    const recall = recallScoped({ query, workspace, home, flags }).map(entry => redactRecallEntry({
      ...entry, score: Number(entry.score.toFixed(3)), snippet: entry.summary.slice(0, 120),
    }));
    const plans = flags.includePlans ? findMatchingPlans(workspace, query, flags.limit || 3) : [];
    return { query: redactSecrets(query), scope: flags.scope, recall, plans };
  }
  const manifest = loadManifest(copilotHome, workspace, { home });
  const recall = rankRecall(query, {
    copilotHome,
    workspace,
    limit: flags.limit || 3,
    collection: flags.collection,
    minScore: flags.minScore ?? 0.15,
    home,
    manifest,
      }).map((e) => redactRecallEntry({
    docid: e.docid || e.id,
    path: e.path,
    title: e.title || e.id,
    score: Number(e.score.toFixed(3)),
    summary: e.summary || '',
    snippet: e.snippet || '',
    scope: e.scope,
    kind: e.kind || 'solution',
    ranker: e.ranker || 'overlap',
  }));

  const plans = flags.includePlans
    ? findMatchingPlans(workspace, query, flags.limit || 3)
    : [];

  return { query, recall, plans, ...(manifest.warnings?.length ? { warnings: manifest.warnings } : {}) };
}
