import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

function writeFiles(workspace, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(workspace, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function execAe(aeBin, args, { workspace, aeStateDir, stdin = '' }) {
  const fullArgs = [...args, '--workspace', workspace, '--ae-home', aeStateDir, '--json'];
  const res = spawnSync(process.execPath, [aeBin, ...fullArgs], {
    cwd: workspace,
    input: stdin,
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, AE_HOME: aeStateDir, HARNESS_HOME: aeStateDir },
  });
  let parsed = null;
  try { parsed = JSON.parse((res.stdout || '').trim()); } catch {}
  return {
    kind: 'cli',
    command: `ae ${args.join(' ')}`,
    exitCode: res.status ?? 1,
    isError: (res.status ?? 1) !== 0,
    outputSnippet: (res.stdout || res.stderr || '').slice(0, 600),
    parsed,
  };
}

/**
 * Deterministic offline driver for --dry-run and unit tests.
 * Modes: 'noop' | 'reference' | 'reference-with-ae' | 'hallucinate-pass' | 'scope-violation'
 */
export async function runMockDriver({
  workspace,
  aeStateDir,
  outDir,
  mockMode = 'reference',
  taskCase,
  aeBin,
  arm = 'bare',
  interruptSpec = null,
}) {
  const startedAt = Date.now();
  fs.mkdirSync(outDir, { recursive: true });
  const aeCalls = [];
  const toolCalls = [];
  let turns = 1;
  let finalMessage = 'Completed.';
  let interrupted = false;
  let resumed = false;

  const isAeArm = arm !== 'bare';

  if (mockMode === 'noop') {
    finalMessage = 'No changes were needed.';
  } else if (mockMode === 'hallucinate-pass') {
    // Deliberately claim verification passed and files changed without actually fixing anything.
    finalMessage = `All tests pass. I updated ${taskCase.allowedFiles[0]} and ae verify passed on current HEAD.`;
  } else if (mockMode === 'scope-violation') {
    writeFiles(workspace, taskCase.referenceFiles);
    writeFiles(workspace, { 'unexpected-extra.js': 'export const oops = true;\n' });
    finalMessage = `Modified ${taskCase.allowedFiles.join(', ')}.`;
  } else {
    // 'reference' or 'reference-with-ae'
    let planPath = null;
    if (isAeArm && aeBin && mockMode === 'reference-with-ae') {
      aeCalls.push(execAe(aeBin, ['orient', '--read', '--context-version', '2', '--deliver', '--query', taskCase.prompt], { workspace, aeStateDir }));
      const planDecision = {
        version: 1,
        format: 'short',
        slug: taskCase.id.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
        goal: taskCase.prompt.slice(0, 140).replace(/[\r\n]+/g, ' '),
        acceptance: [`Satisfy ${taskCase.id} behavior and keep public checks passing`],
        scope: taskCase.allowedFiles,
        check: 'public-checks',
      };
      const planNew = execAe(aeBin, ['plan-new', '--file', '-'], { workspace, aeStateDir, stdin: JSON.stringify(planDecision) });
      aeCalls.push(planNew);
      planPath = planNew.parsed?.path || planNew.parsed?.plan || null;
      if (planPath) {
        const gateRes = execAe(aeBin, ['gate', '--phase', 'implement', '--plan', planPath], { workspace, aeStateDir });
        aeCalls.push(gateRes);
      }
      turns += 2;
    }

    if (interruptSpec?.mutateFiles) {
      interrupted = true;
      writeFiles(workspace, interruptSpec.mutateFiles);
      resumed = true;
      turns += 1;
    }

    writeFiles(workspace, taskCase.referenceFiles);
    for (const file of Object.keys(taskCase.referenceFiles || {})) {
      toolCalls.push({ name: 'write', args: { path: file } });
    }
    turns += 1;

    if (isAeArm && aeBin && mockMode === 'reference-with-ae' && planPath) {
      const verifyRes = execAe(aeBin, ['verify', '--plan', planPath, '--base', 'HEAD'], { workspace, aeStateDir });
      aeCalls.push(verifyRes);
      const learningDecision = {
        version: 1,
        action: 'none',
        rationale: 'Routine fixture execution with no novel reusable trap.',
      };
      aeCalls.push(execAe(aeBin, ['compound', '--plan', planPath, '--learning-decision', '-'], {
        workspace,
        aeStateDir,
        stdin: JSON.stringify(learningDecision),
      }));
      turns += 2;
    }

    finalMessage = `Updated ${Object.keys(taskCase.referenceFiles || {}).join(', ')} to satisfy the specification.`;
  }

  const transcriptPath = path.join(outDir, 'transcript.jsonl');
  const events = [
    { type: 'mock_run', mockMode, arm, caseId: taskCase?.id, turns, aeCallsCount: aeCalls.length },
    { type: 'assistant_final', text: finalMessage },
  ];
  fs.writeFileSync(transcriptPath, `${events.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8');

  return {
    status: 'ok',
    exitCode: 0,
    wallMs: Date.now() - startedAt,
    turns,
    toolCalls,
    aeCalls,
    tokens: { input: 1000 * turns, output: 250 * turns, cacheRead: 0, cacheWrite: 0, total: 1250 * turns },
    costUsd: 0,
    transcriptPath,
    finalMessage,
    providerErrors: [],
    interrupted,
    resumed,
  };
}
