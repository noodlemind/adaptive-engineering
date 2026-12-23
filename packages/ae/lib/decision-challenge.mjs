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
    const match = challenges.find(rule => rule.matches.test(text));
    if (match) return { kind: match.kind, question: match.question };
  }
}
