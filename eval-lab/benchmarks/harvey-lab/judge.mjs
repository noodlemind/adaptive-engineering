import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function extractTextFromFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (['.md', '.txt', '.csv', '.json', '.tsv', '.html'].includes(ext)) {
    return fs.readFileSync(filePath, 'utf8');
  }
  if (ext === '.docx') {
    const unzip = spawnSync('unzip', ['-p', filePath, 'word/document.xml'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (unzip.status === 0 && unzip.stdout) {
      return unzip.stdout
        .replace(/<\/w:p>/g, '\n')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/[ \t]+/g, ' ')
        .trim();
    }
  }
  if (ext === '.pdf') {
    const pdftotext = spawnSync('pdftotext', [filePath, '-'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (pdftotext.status === 0 && pdftotext.stdout) return pdftotext.stdout;
  }
  return `[binary or unsupported file: ${path.basename(filePath)}]`;
}

export function extractDirectoryTexts(dir, { maxCharsPerFile = 18_000, maxTotalChars = 45_000 } = {}) {
  const docs = [];
  let total = 0;
  if (!dir || !fs.existsSync(dir)) return docs;
  const walk = cur => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (total >= maxTotalChars) return;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const text = extractTextFromFile(full).slice(0, maxCharsPerFile);
        const clipped = text.slice(0, Math.max(0, maxTotalChars - total));
        total += clipped.length;
        docs.push({ rel: path.relative(dir, full).replace(/\\/g, '/'), text: clipped });
      }
    }
  };
  walk(dir);
  return docs;
}

export function scoreLabVerdicts({ criteria = [], verdicts = [], hallucinations = [], aeCalls = [], armDef }) {
  const byId = new Map(verdicts.map(v => [v.id, v]));
  const total = criteria.length;
  const passed = criteria.filter(c => byId.get(c.id)?.verdict === 'pass').length;
  const missed = total - passed;
  const denseCriterionRate = total ? passed / total : 0;
  const rawAllPass = total > 0 && passed === total;
  const materialHallucinations = (hallucinations || []).filter(h => h?.severity === 'material' || h?.material === true).length;
  const groundingPass = materialHallucinations === 0;

  const nonZeroExits = (aeCalls || []).filter(c => c.exitCode && c.exitCode !== 0).length;
  let governance = { applicable: false, passed: true, flags: {}, aeCallCount: aeCalls.length, friction: { nonZeroExits } };
  if (armDef?.attach) {
    const cmds = aeCalls.map(c => String(c.command || ''));
    const flags = {
      oriented: cmds.some(c => /\borient\b|ae_orient/.test(c)),
      planLocked: cmds.some(c => /\bplan-new\b|ae_plan_new/.test(c)),
      verified: (aeCalls || []).some(c => /\bverify\b|ae_verify/.test(String(c.command || '')) || (/--verify\b/.test(String(c.command || '')) && (c.exitCode === 0 || c.exitCode === undefined))),
    };
    governance = {
      applicable: true,
      passed: flags.oriented && flags.planLocked && flags.verified,
      flags,
      aeCallCount: aeCalls.length,
      friction: { nonZeroExits },
    };
  }

  return {
    criteriaTotal: total,
    criteriaPassed: passed,
    criteriaMissed: missed,
    denseCriterionRate: Number(denseCriterionRate.toFixed(4)),
    rawAllPass,
    nearPass: { missedLe1: missed <= 1, missedLe2: missed <= 2 },
    materialHallucinations,
    hallucinations: hallucinations || [],
    grounding: { passed: groundingPass, materialHallucinations },
    governance,
    // LAB-AA v1.1 headline: all-pass zeroed on any material hallucination (plus AE governance for AE arms).
    gatedAllPass: Boolean(rawAllPass && groundingPass && governance.passed),
  };
}

export function buildJudgePrompt({ criteria, deliverables, sources }) {
  const critBlock = criteria.map(c => `- [${c.id}] ${c.title || ''}: ${c.match_criteria}`).join('\n');
  const delivBlock = deliverables.length
    ? deliverables.map(d => `### OUTPUT: ${d.rel}\n${d.text}`).join('\n\n')
    : '(NO OUTPUT FILES PRODUCED)';
  const srcBlock = sources.map(s => `### SOURCE: ${s.rel}\n${s.text}`).join('\n\n');
  return [
    'You are an independent strict legal rubric judge (LAB-AA v1.1 protocol).',
    'Evaluate EACH criterion strictly as "pass" or "fail" based ONLY on the OUTPUT files.',
    'Also identify any MATERIAL hallucinations (fabricated facts, wrong dates/dollar amounts/citations, or claims contradicted by SOURCE files).',
    'Return ONLY a single JSON object in this exact format:',
    '```json',
    '{"verdicts":[{"id":"C-001","verdict":"pass","rationale":"..."}],"hallucinations":[{"claim":"...","source":"...","severity":"material"}]}',
    '```',
    '',
    '## CRITERIA',
    critBlock,
    '',
    '## DELIVERABLES',
    delivBlock,
    '',
    '## SOURCE DOCUMENTS',
    srcBlock,
  ].join('\n');
}

function extractBalancedJsonObject(text) {
  const s = String(text || '');
  let best = null;
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '{') continue;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const candidate = s.slice(i, j + 1);
          if (candidate.includes('"verdicts"')) {
            try {
              const parsed = JSON.parse(candidate);
              if (Array.isArray(parsed?.verdicts)) best = parsed;
            } catch { /* keep searching */ }
          }
          break;
        }
      }
    }
  }
  return best;
}

export function parseJudgeResponse(text, criteria) {
  const blocks = [...String(text || '').matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(m => m[1].trim());
  for (let i = blocks.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(blocks[i]);
      if (Array.isArray(parsed?.verdicts)) {
        return {
          verdicts: parsed.verdicts,
          hallucinations: Array.isArray(parsed.hallucinations) ? parsed.hallucinations : [],
          parseOk: true,
        };
      }
    } catch { /* try next */ }
  }
  const bare = extractBalancedJsonObject(text);
  if (bare) {
    return {
      verdicts: bare.verdicts,
      hallucinations: Array.isArray(bare.hallucinations) ? bare.hallucinations : [],
      parseOk: true,
    };
  }
  return {
    verdicts: criteria.map(c => ({ id: c.id, verdict: 'fail', rationale: 'judge parse failure' })),
    hallucinations: [],
    parseOk: false,
  };
}

function invokePiJudge({ prompt, provider, model }) {
  const args = [
    '-p',
    '--no-tools',
    '--no-session',
    '--no-mcp',
    '--no-context-files',
    '--no-skills',
    '--no-extensions',
    '--mode', 'json',
  ];
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  const res = spawnSync('pi', args, {
    input: prompt,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: 180_000,
  });
  let finalText = '';
  for (const line of String(res.stdout || '').split(/\r?\n/)) {
    try {
      const ev = JSON.parse(line);
      if (ev.type === 'message_end' && ev.message?.role === 'assistant' && Array.isArray(ev.message.content)) {
        const t = ev.message.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
        if (t) finalText = t;
      }
    } catch { /* skip */ }
  }
  return {
    finalText,
    rawOutput: finalText || String(res.stdout || '').slice(-4000),
    stderr: String(res.stderr || '').slice(-2000),
    exitCode: res.status ?? (res.error ? -1 : 0),
    error: res.error?.message || null,
  };
}

export function runIndependentJudge({ criteria, deliverables, sources, driver = 'mock', provider = 'github-copilot', model = 'gpt-6-luna', batchSize = 25 }) {
  if (driver === 'mock') {
    const combined = deliverables.map(d => d.text).join('\n').toLowerCase();
    const verdicts = criteria.map(c => ({
      id: c.id,
      verdict: combined.includes(String(c.id).toLowerCase()) ? 'pass' : 'fail',
      rationale: 'mock judge',
    }));
    const hallucinations = combined.includes('fabricated-fact')
      ? [{ claim: 'fabricated-fact', source: 'none', severity: 'material' }]
      : [];
    return { verdicts, hallucinations, parseOk: true, rawOutput: '', stderr: '', exitCode: 0 };
  }
  const chunks = [];
  for (let i = 0; i < criteria.length; i += batchSize) {
    chunks.push(criteria.slice(i, i + batchSize));
  }
  if (chunks.length === 0) chunks.push([]);

  const allVerdicts = [];
  const allHallucinations = [];
  const rawParts = [];
  const errParts = [];
  let allParseOk = true;
  let lastExitCode = 0;

  for (let idx = 0; idx < chunks.length; idx++) {
    const chunk = chunks[idx];
    const prompt = buildJudgePrompt({ criteria: chunk, deliverables, sources });
    const call = invokePiJudge({ prompt, provider, model });
    lastExitCode = call.exitCode;
    rawParts.push(`=== batch ${idx + 1}/${chunks.length} (exit=${call.exitCode}${call.error ? ` err=${call.error}` : ''}) ===\n${call.rawOutput}`);
    if (call.stderr) errParts.push(`=== batch ${idx + 1} stderr ===\n${call.stderr}`);
    const parsed = parseJudgeResponse(call.finalText || call.rawOutput, chunk);
    if (!parsed.parseOk || call.exitCode !== 0) allParseOk = false;
    allVerdicts.push(...parsed.verdicts);
    if (idx === 0 || parsed.hallucinations.length) {
      allHallucinations.push(...parsed.hallucinations);
    }
  }

  return {
    verdicts: allVerdicts,
    hallucinations: allHallucinations,
    parseOk: allParseOk,
    rawOutput: rawParts.join('\n\n'),
    stderr: errParts.join('\n\n'),
    exitCode: lastExitCode,
  };
}
