import { planRecordRoot } from './plan-authority.mjs';
import { assertNoSymlinkAncestors, readFileNoFollow } from './fs-safe.mjs';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import { runProcess } from './runner.mjs';
import { resolveConfig } from './config.mjs';
import { resolveControls } from './controls.mjs';
import { buildChildEnv } from './exec-policy.mjs';
import { resolveCopilotHome } from './paths.mjs';
import { isProjectTrusted } from './trust.mjs';
import { createRedactor, redactionMarker } from './redact.mjs';
import { artifactPathsProblem, allocateCheckArtifacts, captureCheckArtifacts, discardCheckArtifacts } from './check-artifacts.mjs';
import { checkoutRuntimeDir } from './project-layout.mjs';

import { projectAuthorityFile } from './project-authority.mjs';
import { scanFormalAntiCheat, validateFormalConfig } from './formal/anti-cheat.mjs';
import { collectChangedFiles } from './plan-scope.mjs';
import { reviewImpact } from './review-impact.mjs';
import { RELATED_TEST_MODES, relatedImpactFiles, resolveRelatedTestArgs } from './related-tests.mjs';

export const CHECKS_REL = '.ae-project/checks.yaml';

/** The complete schema a check entry accepts. Anything else is ignored. */
export const CHECK_TIMEOUT_DEFAULT_SECONDS = 600;
export const CHECK_TIMEOUT_MIN_SECONDS = 1;
export const CHECK_TIMEOUT_MAX_SECONDS = 3600;
export const CHECK_OUTPUT_MAX_CHARS = 4000;
const CHECK_SECRET_PATTERN_OVERLAP_CHARS = 64 * 1024;

/** Legacy per-check status vocabulary, preserved byte-for-byte from the
 * pre-runner spawnSync era. Distinct from the unified status vocabulary in
 * lib/envelope.mjs; `unifiedStatusForCheck` in verify.mjs is the only bridge. */
export const CHECK_STATUSES = Object.freeze(['passed', 'failed', 'timeout', 'unavailable']);

function resultCheck(id, status, message, extra = {}) {
  return { id, status, message, ...extra };
}

export function loadNamedChecks(workspace, options) {
  let source;
  try {
    source = projectAuthorityFile(workspace, 'checks.yaml', options);
    const full = source.path;
    if (!fs.lstatSync(full, { throwIfNoEntry: false })) return { checks: null, error: `Trusted check config not found: ${full}`, source: full };
    const content = readFileNoFollow(full, { root: source.root, maxBytes: 1024 * 1024, encoding: null });
    if (content === null) throw new Error('Named check source is unreadable or nonregular');
    const parsed = YAML.parse(content.toString('utf8'), { maxAliasCount: 50 });
    if (parsed?.version !== 1 || !parsed.checks || typeof parsed.checks !== 'object' || Array.isArray(parsed.checks)) {
      return { checks: null, error: `${source.display} must declare version: 1 and checks` };
    }
    return { checks: parsed.checks, error: null, source: source.path, sourceRoot: source.root, sourceMode: source.mode, sourceDigest: createHash('sha256').update(content).digest('hex') };
  } catch (error) {
    return { checks: null, error: `Invalid project checks${source ? ` ${source.display}` : ''}: ${error.message}` };
  }
}

function declaredProof(config) {
  if (!config || !Object.hasOwn(config, 'proof')) return 'behavior';
  if (config.proof === 'type-check' || config.proof === 'behavior' || config.proof === 'formal') return config.proof;
  return null;
}

// Older records could report success after skipping tests or running an unclassified fallback.
export function hasExecutedProof(check) {
  return check?.status === 'passed' && !check.skippedRelatedTests &&
    ['behavior', 'type-check', 'formal'].includes(check.proof) &&
    (check.relatedTests?.length !== 0 || check.fallbackProof === check.proof);
}

export function validateCommand(name, config) {
  if (!config || !Array.isArray(config.command) || config.command.length === 0) {
    return `${name}.command must be a non-empty argv array`;
  }
  if (!config.command.every((part) => typeof part === 'string' && part.length > 0)) {
    return `${name}.command entries must be non-empty strings`;
  }
  const timeout = config.timeout_seconds ?? CHECK_TIMEOUT_DEFAULT_SECONDS;
  if (!Number.isInteger(timeout) || timeout < CHECK_TIMEOUT_MIN_SECONDS || timeout > CHECK_TIMEOUT_MAX_SECONDS) {
    return `${name}.timeout_seconds must be an integer from ${CHECK_TIMEOUT_MIN_SECONDS} to ${CHECK_TIMEOUT_MAX_SECONDS}`;
  }
  if (config.proof !== undefined && config.proof !== 'type-check' && config.proof !== 'behavior' && config.proof !== 'formal') {
    return `${name}.proof must be type-check, behavior, or formal`;
  }
  if (config.related_tests !== undefined && typeof config.related_tests !== 'boolean' && !RELATED_TEST_MODES.includes(config.related_tests)) {
    return `${name}.related_tests must be a boolean or one of ${RELATED_TEST_MODES.join(', ')}`;
  }
  if (config.max_related_tests !== undefined && (!Number.isInteger(config.max_related_tests) || config.max_related_tests < 1 || config.max_related_tests > 10)) {
    return `${name}.max_related_tests must be an integer from 1 to 10`;
  }
  if (config.fallback_command !== undefined) {
    if (!Array.isArray(config.fallback_command) || config.fallback_command.length === 0 || !config.fallback_command.every((part) => typeof part === 'string' && part.length > 0)) {
      return `${name}.fallback_command must be a non-empty argv array of non-empty strings`;
    }
  }
  if (config.fallback_proof !== undefined && (!config.related_tests || !config.fallback_command ||
      !['behavior', 'type-check'].includes(config.fallback_proof) ||
      (config.fallback_proof === 'behavior' && declaredProof(config) !== 'behavior'))) {
    return `${name}.fallback_proof requires related_tests and fallback_command and cannot upgrade the primary proof`;
  }
  if (config.related_tests && config.fallback_command && config.proof === 'formal') return `${name}.formal checks cannot substitute a fallback command`;
  const formalError = validateFormalConfig(name, config);
  if (formalError) return formalError;
  const artifactProblem = artifactPathsProblem(config.artifacts);
  return artifactProblem ? `${name}.${artifactProblem}` : null;
}

/** The canonical spelling of a path, falling back to the resolved lexical form
 * when it does not exist — an audit record is worth writing either way. */
function canonicalPath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function secretScanOverlap(redactText) {
  let overlap = CHECK_SECRET_PATTERN_OVERLAP_CHARS;
  for (const value of Object.values(process.env)) {
    if (typeof value !== 'string') continue;
    if (value.length > overlap && redactText(value) !== value) overlap = value.length;
    try {
      const encoded = encodeURIComponent(value);
      if (encoded.length > overlap && redactText(encoded) !== encoded) overlap = encoded.length;
    } catch {
      // The shared redactor also falls back to a raw literal for lone surrogates.
    }
  }
  return overlap;
}

function observeCheckOutput(onChunk, redactText, overlap) {
  let carry = '';
  let privateKeySeen = false;
  let secretSeen = false;
  return {
    push(chunk) {
      const text = carry + String(chunk);
      privateKeySeen ||= /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
      secretSeen ||= privateKeySeen || redactText(text) !== text;
      carry = text.slice(-overlap);
      onChunk?.(chunk);
    },
    retained(text, omittedChars) {
      if (privateKeySeen) return redactionMarker('private-key');
      if (secretSeen && omittedChars > 0) return redactionMarker('truncated-output');
      return redactText(text);
    },
  };
}

export async function runNamedCheck(workspace, name, config, { signal, onStdout, onStderr, copilotHome = null, events = null, recordRoot = workspace, home: harnessHome, changedFiles = null, impactFiles = null, base = 'HEAD' } = {}) {
  let proof = declaredProof(config);
  const finish = (result) => (proof == null ? result : { ...result, proof });
  const invalid = validateCommand(name, config);
  if (invalid) return finish(resultCheck(name, 'unavailable', invalid));

  let resolvedArgv = config.command;
  let relatedTestTargets = null;
  if (config.related_tests) {
    const scope = Array.isArray(changedFiles) ? { files: changedFiles } : collectChangedFiles(workspace, base);
    if (scope.error) return resultCheck(name, 'inconclusive', scope.error);
    const effectiveChanged = scope.files;
    const targets = resolveRelatedTestArgs(workspace, {
      mode: config.related_tests,
      changedFiles: effectiveChanged,
      impactFiles: impactFiles ?? relatedImpactFiles(reviewImpact({ workspace, home: harnessHome, files: effectiveChanged }), effectiveChanged),
      maxFiles: config.max_related_tests ?? 3,
    });
    relatedTestTargets = targets;
    if (targets.length > 0) {
      resolvedArgv = [...config.command, ...targets];
    } else if (Array.isArray(config.fallback_command) && config.fallback_command.length > 0) {
      proof = config.fallback_proof ?? null;
      resolvedArgv = [...config.fallback_command];
    } else {
      return resultCheck(name, 'inconclusive', 'No related tests matched. Configure a behavioral fallback or add a companion test.', { skippedRelatedTests: true });
    }
  }

  const timeoutSeconds = config.timeout_seconds ?? CHECK_TIMEOUT_DEFAULT_SECONDS;

  const home = copilotHome ?? resolveCopilotHome(null);
  const cfg = resolveConfig({ copilotHome: home, home: harnessHome, workspace, projectTrusted: isProjectTrusted({ workspace, copilotHome: home, home: harnessHome }) });
  if (cfg.errors.length) {
    const reason = 'refusing to run: the harness configuration has errors';
    return finish(resultCheck(name, 'unavailable', reason, {
      reason, configurationError: true,
      hint: `run \`ae config validate\` — first error: ${cfg.errors[0]}`,
    }));
  }
  const allowlisted = cfg.values['checks.env_allowlist'] === true;
  const envReport = allowlisted ? buildChildEnv({ allow: cfg.values['exec.allow_env'] }) : null;

  const { controls, networkWrapper, degraded } = resolveControls({
    networkPolicy: cfg.values['exec.network'],
    environmentAllowlisted: allowlisted,
  });

  const { redactText, redactValue } = createRedactor();
  const overlap = secretScanOverlap(redactText);
  const stdout = observeCheckOutput(onStdout, redactText, overlap);
  const stderr = observeCheckOutput(onStderr, redactText, overlap);
  let artifactRoot = null;
  try { if (config.artifacts) artifactRoot = allocateCheckArtifacts(recordRoot, name, { home: harnessHome }); }
  catch (error) { return finish(resultCheck(name, 'unavailable', error.message)); }
  // A named check is a new run, not a worker of an enclosing node:test process.
  // Inheriting this private marker makes `node --test` skip its assertions.
  const artifactDir = artifactRoot ? path.join(checkoutRuntimeDir(recordRoot, { home: harnessHome }), artifactRoot) : null;
  const checkEnv = { ...(envReport ? envReport.env : process.env), ...(artifactDir ? { HARNESS_CHECK_ARTIFACT_DIR: artifactDir } : {}) };
  delete checkEnv.NODE_TEST_CONTEXT;
  const execution = await runProcess({
    argv: [...networkWrapper, ...resolvedArgv],
    cwd: workspace,
    env: checkEnv,
    timeoutMs: timeoutSeconds * 1000,
    signal,
    ...(process.platform === 'win32' && artifactDir ? { cancellationFile: path.join(artifactDir, '.harness-cancel.json') } : {}),
    onStdout: chunk => stdout.push(chunk),
    onStderr: chunk => stderr.push(chunk),
    maxBuffer: CHECK_OUTPUT_MAX_CHARS,
    bufferMode: 'head-tail',
  });

    const sink = typeof events?.withCommand === 'function' ? events.withCommand('exec') : events;
  sink?.emit?.('exec', {
    result: execution.status === 'ok' ? 'pass' : 'fail',
    status: execution.status,
    exitCode: execution.exitCode,
    durationMs: execution.durationMs,
    exec: {
      shell: false,
      check: name,
      argv: resolvedArgv,
            cwd: canonicalPath(workspace),
      timeoutSeconds,
      env: envReport
        ? { allowed: envReport.allowed, droppedCount: envReport.dropped.length, refused: envReport.refused }
        : { inherited: true },
      signal: execution.signalName,
      truncated: execution.truncated,
      outputTruncation: execution.outputTruncation,
      controls,
      degraded: degraded.map((c) => ({ id: c.id, declared: c.declared, realized: c.realized, reason: c.reason })),
    },
  });
  const output = {
    stdout: stdout.retained(execution.stdout, execution.outputTruncation.stdout.omittedChars),
    stderr: stderr.retained(execution.stderr, execution.outputTruncation.stderr.omittedChars),
    truncated: execution.truncated,
    outputTruncation: execution.outputTruncation,
    durationMs: execution.durationMs,
    ...(relatedTestTargets?.length === 0 && proof ? { fallbackProof: proof } : {}),
    ...(relatedTestTargets ? { relatedTests: relatedTestTargets } : {}),
    ...(execution.cancellationNotice ? { execution: { status: execution.status, pid: execution.pid, groupId: execution.groupId, groupReaped: execution.groupReaped, provenanceError: execution.provenanceError,
      cancellationNotice: execution.cancellationNotice, treeTermination: execution.treeTermination } } : {}),
    ...(artifactRoot ? { artifactRoot } : {}),
  };

  if (artifactRoot) {
    try { output.artifacts = captureCheckArtifacts(recordRoot, artifactRoot, config.artifacts, redactValue, null, { home: harnessHome }); }
    catch (error) {
      discardCheckArtifacts(recordRoot, artifactRoot, { home: harnessHome });
      if (execution.status === 'ok') return finish(resultCheck(name, 'failed', error.message, { ...output, exitCode: execution.exitCode }));
      output.artifactError = error.message;
    }
  }

  if (execution.status === 'cancelled') {
    return finish(resultCheck(name, 'unavailable', 'Cancelled — verification was interrupted', { ...output, cancelled: true }));
  }
  if (execution.status === 'timed-out') {
    return finish(resultCheck(name, 'timeout', `Timed out after ${timeoutSeconds}s`, output));
  }
  if (execution.status === 'failed' && execution.exitCode === null) {
    const detail = execution.signalName ? `Terminated by signal ${execution.signalName}` : 'Named check could not be spawned';
    return finish(resultCheck(name, 'unavailable', detail, output));
  }
  if (execution.status === 'failed') {
    return finish(resultCheck(name, 'failed', `Exited with status ${execution.exitCode}`, { ...output, exitCode: execution.exitCode }));
  }
  if (relatedTestTargets?.length === 0 && !proof) {
    return resultCheck(name, 'inconclusive', 'Fallback ran without fallback_proof. Declare the proof it provides.', { ...output, exitCode: 0 });
  }
  if (proof === 'formal') {
    const antiCheat = scanFormalAntiCheat({
      workspace,
      specPath: config.formal?.spec || null,
      tool: config.formal?.tool || null,
      stdout: execution.stdout,
      stderr: execution.stderr,
    });
    const formalMeta = {
      tool: config.formal?.tool || antiCheat.tool || null,
      spec: config.formal?.spec || null,
      syncCommit: config.formal?.sync_commit || null,
      antiCheat,
    };
    if (!antiCheat.passed) {
      return finish(resultCheck(name, 'failed', `Formal verification anti-cheat failed: ${antiCheat.findings.map((f) => f.message).join('; ')}`, { ...output, exitCode: 0, formal: formalMeta }));
    }
    return finish(resultCheck(name, 'passed', 'Named formal check passed', { ...output, exitCode: 0, formal: formalMeta }));
  }
  return finish(resultCheck(name, 'passed', 'Named check passed', { ...output, exitCode: 0 }));
}
