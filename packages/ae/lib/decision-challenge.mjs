const challenges = [
  {
    kind: 'grounding',
    matches: /\b(?:source documents?|material claims?|citations?|legal analysis|due diligence|source records?)\b|\.docx\b|引文|出处/i,
    question: 'Which material claim could the sources contradict? Check its exact passage, date and exceptions. Qualify or omit unsupported claims.',
  },
  {
    kind: 'recovery',
    matches: /\b(?:retr(?:y|ies|ied)|idempoten\w*|redeliver\w*|rollback|lost response|partial failure|duplicate (?:write|payment|request)s?)\b|重试|重复提交/i,
    question: 'If the effect succeeds but its response is lost, what happens on retry? Trace the caller and test both sides of the failure boundary.',
  },
  {
    kind: 'selection',
    matches: /\b(?:rank(?:ing|ed)?|precedence|priority|tie[- ]?break\w*|tie[ds]?|closest|best match|most relevant|competing|candidates?)\b|\b(?:sort(?:ed)?|(?:min|max))\s*\([^\n]{0,160}(?:key\s*=|=>)|优先级|最匹配|排序/i,
    question: 'Find two plausible rules that choose different winners on the same input. Check the contract and callers, then test that case, a tie and reversed order.',
  },
  {
    kind: 'calculation',
    matches: /\b(?:conversion rates?|denominator|averages?|percentages?|totals?|rounding|percentiles?|ratios?|aggregat(?:e|ion))\b|转化率|分母|汇总/i,
    question: 'Which records belong in the calculation? Recompute a small example independently, including an excluded record and a boundary value.',
  },
];

export function decisionChallenge(...evidence) {
  for (const text of evidence) {
    if (typeof text !== 'string') continue;
    const words = text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
    const match = challenges.find(rule => rule.matches.test(words));
    if (match) return { kind: match.kind, question: match.question };
  }
}

export function evidenceGuidance(intent, { challenge, changedFiles = [], callers = [], proseOnly = false } = {}) {
  const text = String(intent || '').replace(/[_-]/g, ' ');
  if (challenge?.kind === 'grounding' || /\b(?:research|source analysis|legal memo)\b|证据来源/i.test(text)) {
    return { kind: 'sources', evidence: 'Map material claims to source passages and note conflicting evidence.' };
  }
  if (challenge?.kind === 'recovery' || /\b(?:payments?|charge[sd]?|refunds?|permissions?|authentication|authorization|migration|irreversible|data loss|delete records)\b|支付|退款|权限|不可逆/i.test(text)) {
    return { kind: 'consequential', evidence: 'State the invariant. Check failure and recovery with independent evidence.' };
  }
  if (/\b(?:architecture|redesign|module boundaries|service boundaries|rearchitect)\b|架构/i.test(text)) {
    return { kind: 'architecture', evidence: 'Compare alternatives and map dependency boundaries before settling on a plan.' };
  }
  if (proseOnly || (!changedFiles.length && /\b(?:typo|readme|documentation|proofread)\b|错别字/i.test(text))) {
    return { kind: 'prose', evidence: 'Check the changed text, links and examples in context.' };
  }
  if (callers.length || /\b(?:shared library|public api|backward compatibility|breaking change)\b|公共接口|向后兼容/i.test(text)) {
    return { kind: 'shared', evidence: 'Trace affected callers and check compatibility against existing behavior.' };
  }
  return { kind: 'focused', evidence: 'Reproduce the behavior and verify the smallest regression case.' };
}
