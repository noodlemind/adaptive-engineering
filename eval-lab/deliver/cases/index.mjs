import { DEV_CASES } from './dev-cases.mjs';
import { HELDOUT_CASES } from './heldout-cases.mjs';

export const ALL_CASES = [...DEV_CASES, ...HELDOUT_CASES];

export function selectCases(split = 'all') {
  if (split === 'dev' || split === 'development') return [...DEV_CASES];
  if (split === 'held-out' || split === 'heldout') return [...HELDOUT_CASES];
  if (split === 'all') return [...ALL_CASES];
  throw new Error(`Invalid split: ${split} (expected dev, held-out, or all)`);
}
