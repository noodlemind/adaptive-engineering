import { DEV_CASES } from './dev-cases.mjs';
import { HELDOUT_CASES } from './heldout-cases.mjs';
import { HARD_DEV_CASES, HARD_HELDOUT_CASES } from './hard-cases.mjs';

export const ALL_CASES = [...DEV_CASES, ...HELDOUT_CASES, ...HARD_DEV_CASES, ...HARD_HELDOUT_CASES];

export function selectCases(split = 'all') {
  if (split === 'dev' || split === 'development') return [...DEV_CASES];
  if (split === 'held-out' || split === 'heldout') return [...HELDOUT_CASES];
  if (split === 'hard-dev') return [...HARD_DEV_CASES];
  if (split === 'hard-heldout' || split === 'hard-held-out') return [...HARD_HELDOUT_CASES];
  if (split === 'all') return [...ALL_CASES];
  throw new Error(`Invalid split: ${split} (expected dev, held-out, hard-dev, hard-heldout, or all)`);
}
