import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

export const BLINK_EXIT_CODES = Object.freeze({
  ok: 0,
  E_IO: 1,
  E_USAGE: 2,
  E_NOT_FOUND: 3,
  E_CONFLICT: 4,
  E_INVALID_INPUT: 5,
  E_AMBIGUOUS: 6,
});

export const BLINK_BATCH_OPS = Object.freeze([
  'put',
  'get',
  'amend',
  'supersede',
  'retire',
  'list',
  'search',
  'links',
  'graph',
  'path',
  'trail_append',
  'trail_show',
  'notebooks',
]);

const BLINK_BATCH_OP_SET = new Set(BLINK_BATCH_OPS);

export class BlinkClientError extends Error {
  constructor(message, { code = 'E_BLINK', exitCode = 1, command = null, notebook = null, data = null, stderr = '' } = {}) {
    super(message);
    this.name = 'BlinkClientError';
    this.code = code;
    this.exitCode = exitCode;
    this.command = command;
    this.notebook = notebook;
    this.data = data;
    this.stderr = stderr;
  }
}

export function resolveBlinkBin(override) {
  if (typeof override === 'string' && override.trim()) return override.trim();
  if (process.env.AE_BLINK_BIN && process.env.AE_BLINK_BIN.trim()) return process.env.AE_BLINK_BIN.trim();
  if (process.env.BLINK_BIN && process.env.BLINK_BIN.trim()) return process.env.BLINK_BIN.trim();
  const repoLocal = new URL('../../../../blink/target/release/blink', import.meta.url);
  try {
    const p = repoLocal.pathname;
    if (fs.existsSync(p)) return p;
  } catch {
    // ignore URL check failures on unusual environments
  }
  return 'blink';
}

function buildWhereArgs(where = []) {
  const args = [];
  if (Array.isArray(where)) {
    for (const item of where) {
      if (typeof item === 'string' && item.includes('=')) {
        args.push('--where', item);
      } else if (Array.isArray(item) && item.length === 2) {
        args.push('--where', `${item[0]}=${item[1]}`);
      } else if (item && typeof item === 'object' && item.key !== undefined) {
        args.push('--where', `${item.key}=${item.value ?? ''}`);
      }
    }
  } else if (where && typeof where === 'object') {
    for (const [k, v] of Object.entries(where)) {
      args.push('--where', `${k}=${v}`);
    }
  }
  return args;
}

function buildKindArgs(kinds = []) {
  const list = typeof kinds === 'string' ? [kinds] : Array.isArray(kinds) ? kinds : [];
  const args = [];
  for (const kind of list) {
    const val = String(kind ?? '').trim();
    if (val) args.push('--kind', val);
  }
  return args;
}

export function createBlinkClient({
  blinkBin,
  blinkHome,
  notebook = null,
  timeoutMs = 15_000,
  maxBuffer = 20 * 1024 * 1024,
  env: extraEnv = null,
} = {}) {
  const bin = resolveBlinkBin(blinkBin);

  function buildEnv() {
    const env = { ...process.env, ...(extraEnv || {}) };
    if (blinkHome) env.BLINK_HOME = String(blinkHome);
    return env;
  }

  function execJson(args, { input = undefined, notebookOverride = undefined } = {}) {
    const nb = notebookOverride !== undefined ? notebookOverride : notebook;
    const fullArgs = [...(nb ? ['--notebook', nb] : []), '--json', ...args];
    const res = spawnSync(bin, fullArgs, {
      input,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer,
      env: buildEnv(),
      shell: false,
    });
    if (res.error) {
      throw new BlinkClientError(`blink invocation failed: ${res.error.message}`, {
        code: res.error.code === 'ETIMEDOUT' ? 'E_TIMEOUT' : 'E_SPAWN',
        exitCode: 1,
        notebook: nb,
        stderr: res.stderr || '',
      });
    }
    const stdout = String(res.stdout || '').trim();
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch (err) {
      throw new BlinkClientError(
        `blink returned invalid JSON (exit ${res.status}): ${err.message}`,
        {
          code: 'E_PROTOCOL',
          exitCode: res.status ?? 1,
          notebook: nb,
          stderr: res.stderr || '',
        }
      );
    }
    if (!parsed || parsed.schema_version !== 1) {
      throw new BlinkClientError('blink response missing schema_version=1 envelope', {
        code: 'E_PROTOCOL',
        exitCode: res.status ?? 1,
        notebook: nb,
        stderr: res.stderr || '',
      });
    }
    if (!parsed.ok || res.status !== 0) {
      const errObj = parsed.error || {};
      throw new BlinkClientError(errObj.message || `blink exited ${res.status}`, {
        code: errObj.code || 'E_BLINK',
        exitCode: res.status ?? 1,
        command: parsed.command || null,
        notebook: parsed.notebook || nb || null,
        data: parsed.data ?? null,
        stderr: res.stderr || '',
      });
    }
    return parsed;
  }

  return {
    bin,
    blinkHome: blinkHome || null,
    notebook,

    ping({ notebook: nbOverride } = {}) {
      try {
        const res = execJson(['doc', 'notebooks'], { notebookOverride: nbOverride });
        return { ok: true, notebook: res.notebook, notebooks: res.data?.notebooks || [] };
      } catch (err) {
        return { ok: false, error: err.message, code: err.code || 'E_BLINK' };
      }
    },

    listNotebooks({ notebook: nbOverride } = {}) {
      return execJson(['doc', 'notebooks'], { notebookOverride: nbOverride }).data;
    },

    ensureNotebook(nb) {
      const res = execJson(['doc', 'list', '--limit', '1'], { notebookOverride: nb });
      return { ok: true, notebook: res.notebook || nb };
    },

    putPage({ path, content, expectRev = undefined, createOnly = false, useJsonStdin = false, notebook: nbOverride } = {}) {
      if (useJsonStdin) {
        const payload = {
          content: String(content ?? ''),
          ...(createOnly || expectRev === 'none'
            ? { create_only: true }
            : typeof expectRev === 'string' && expectRev.trim()
              ? { expect_rev: expectRev.trim() }
              : {}),
        };
        return execJson(['doc', 'put', '--stdin', '--', path], {
          input: JSON.stringify(payload),
          notebookOverride: nbOverride,
        }).data;
      }
      const args = ['doc', 'put'];
      if (createOnly || expectRev === 'none') {
        args.push('--expect-rev', 'none');
      } else if (typeof expectRev === 'string' && expectRev.trim()) {
        args.push('--expect-rev', expectRev.trim());
      }
      args.push('--', path);
      return execJson(args, { input: String(content ?? ''), notebookOverride: nbOverride }).data;
    },

    getPage({ target, backlinks = false, allowMissing = false, notebook: nbOverride } = {}) {
      const args = ['doc', 'get'];
      if (backlinks) args.push('--backlinks');
      args.push('--', target);
      try {
        return execJson(args, { notebookOverride: nbOverride }).data;
      } catch (err) {
        if (allowMissing && err instanceof BlinkClientError && err.code === 'E_NOT_FOUND') {
          return null;
        }
        throw err;
      }
    },

    listPages({ where = [], prefix = undefined, limit = 50, notebook: nbOverride } = {}) {
      const args = ['doc', 'list', '--limit', String(limit)];
      if (prefix) args.push('--prefix', prefix);
      args.push(...buildWhereArgs(where));
      return execJson(args, { notebookOverride: nbOverride }).data?.results || [];
    },

    searchPages({ query, where = [], prefix = undefined, limit = 20, notebook: nbOverride } = {}) {
      const args = ['doc', 'search', '--limit', String(limit)];
      if (prefix) args.push('--prefix', prefix);
      args.push(...buildWhereArgs(where));
      if (query) args.push('--', query);
      return execJson(args, { notebookOverride: nbOverride }).data?.results || [];
    },

    amendPage({ target, expectRev, propOps = [], replaceBody = undefined, notebook: nbOverride } = {}) {
      const payload = {
        expect_rev: expectRev,
        prop_ops: propOps,
        ...(replaceBody !== undefined ? { replace_body: replaceBody } : {}),
      };
      return execJson(['doc', 'amend', '--stdin', '--', target], {
        input: JSON.stringify(payload),
        notebookOverride: nbOverride,
      }).data;
    },

    supersedePage({
      oldTarget,
      expectRev,
      newPath,
      newContent,
      updateOld = true,
      opId = undefined,
      actor = undefined,
      reason = undefined,
      notebook: nbOverride,
    } = {}) {
      const payload = {
        expect_rev: expectRev,
        new_path: newPath,
        new_content: newContent,
        update_old: Boolean(updateOld),
        ...(opId ? { op_id: opId } : {}),
        ...(actor ? { actor } : {}),
        ...(reason ? { reason } : {}),
      };
      return execJson(['doc', 'supersede', '--stdin', '--', oldTarget], {
        input: JSON.stringify(payload),
        notebookOverride: nbOverride,
      }).data;
    },

    retirePage({ target, expectRev, reason = undefined, actor = undefined, notebook: nbOverride } = {}) {
      const args = ['doc', 'retire', '--expect-rev', expectRev];
      if (reason) args.push('--reason', reason);
      if (actor) args.push('--actor', actor);
      args.push('--', target);
      return execJson(args, { notebookOverride: nbOverride }).data;
    },

    getLinks({ target, depth = 1, direction = undefined, kinds = [], notebook: nbOverride } = {}) {
      const args = ['doc', 'links', '--depth', String(depth)];
      if (direction) args.push('--direction', direction);
      args.push(...buildKindArgs(kinds), '--', target);
      return execJson(args, { notebookOverride: nbOverride }).data?.edges || [];
    },

    getGraph({
      target = undefined,
      depth = undefined,
      direction = undefined,
      kinds = [],
      where = [],
      prefix = undefined,
      format = 'json',
      orphans = false,
      dangling = false,
      cycles = false,
      limit = undefined,
      notebook: nbOverride,
    } = {}) {
      const args = ['doc', 'graph'];
      if (depth !== undefined) args.push('--depth', String(depth));
      if (direction) args.push('--direction', direction);
      args.push(...buildKindArgs(kinds), ...buildWhereArgs(where));
      if (prefix) args.push('--prefix', prefix);
      if (format) args.push('--format', format);
      if (orphans) args.push('--orphans');
      if (dangling) args.push('--dangling');
      if (cycles) args.push('--cycles');
      if (limit !== undefined) args.push('--limit', String(limit));
      if (target) args.push('--', target);
      return execJson(args, { notebookOverride: nbOverride }).data;
    },

    getPath({ from, to, depth = undefined, direction = undefined, kinds = [], notebook: nbOverride } = {}) {
      const args = ['doc', 'path'];
      if (depth !== undefined) args.push('--depth', String(depth));
      if (direction) args.push('--direction', direction);
      args.push(...buildKindArgs(kinds), '--', from, to);
      return execJson(args, { notebookOverride: nbOverride }).data;
    },

    appendTrail({
      target,
      op = 'note',
      actor = undefined,
      prevRev = undefined,
      newRev = undefined,
      opId = undefined,
      note = undefined,
      notebook: nbOverride,
    } = {}) {
      const args = ['doc', 'trail', 'append', '--stdin', '--', target];
      const payload = {
        op,
        ...(actor ? { actor } : {}),
        ...(prevRev ? { prev_rev: prevRev } : {}),
        ...(newRev ? { new_rev: newRev } : {}),
        ...(opId ? { op_id: opId } : {}),
        ...(note !== undefined ? { note } : {}),
      };
      return execJson(args, {
        input: JSON.stringify(payload),
        notebookOverride: nbOverride,
      }).data;
    },

    showTrail({ target = undefined, notebook: nbOverride } = {}) {
      const args = ['doc', 'trail', 'show'];
      if (target) args.push('--', target);
      return execJson(args, { notebookOverride: nbOverride }).data?.events || [];
    },

    batch(ops = [], { notebook: nbOverride } = {}) {
      const nb = nbOverride !== undefined ? nbOverride : notebook;
      for (const item of ops) {
        if (!item || !BLINK_BATCH_OP_SET.has(item.op)) {
          throw new BlinkClientError(`unsupported blink batch op: ${item?.op}`, {
            code: 'E_USAGE',
            exitCode: BLINK_EXIT_CODES.E_USAGE,
            notebook: nb,
          });
        }
      }
      const lines = ops.map((item, idx) =>
        JSON.stringify({
          id: item.id !== undefined ? item.id : idx,
          ...(item.notebook ? { notebook: item.notebook } : {}),
          op: item.op,
          args: item.args || {},
        })
      );
      const ndjson = lines.length ? `${lines.join('\n')}\n` : '';
      const fullArgs = [...(nb ? ['--notebook', nb] : []), '--batch'];
      const res = spawnSync(bin, fullArgs, {
        input: ndjson,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer,
        env: buildEnv(),
        shell: false,
      });
      if (res.error) {
        throw new BlinkClientError(`blink batch failed: ${res.error.message}`, {
          code: res.error.code === 'ETIMEDOUT' ? 'E_TIMEOUT' : 'E_SPAWN',
          exitCode: 1,
          notebook: nb,
          stderr: res.stderr || '',
        });
      }
      const rawLines = String(res.stdout || '')
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const results = rawLines.map((line) => {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (err) {
          throw new BlinkClientError(`blink batch emitted invalid JSON: ${err.message}`, {
            code: 'E_PROTOCOL',
            exitCode: res.status ?? 1,
            notebook: nb,
            stderr: res.stderr || '',
          });
        }
        if (!parsed || parsed.schema_version !== 1) {
          throw new BlinkClientError('blink batch line missing schema_version=1', {
            code: 'E_PROTOCOL',
            exitCode: res.status ?? 1,
            notebook: nb,
            stderr: res.stderr || '',
          });
        }
        return parsed;
      });
      return {
        ok: res.status === 0,
        exitCode: res.status ?? 1,
        results,
      };
    },
  };
}
