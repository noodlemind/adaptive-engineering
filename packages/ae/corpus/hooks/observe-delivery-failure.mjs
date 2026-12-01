import fs from 'node:fs';
import { observeDeliveryTool } from './lib/delivery-action.mjs';
import { normalizeToolPayload } from './lib/tool-payload.mjs';

try {
  const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
  await observeDeliveryTool(payload, normalizeToolPayload(payload), 'post', false);
} catch (error) {
  console.error(`[harness hook] Deliver failure observation unavailable: ${error.message}`);
}
console.log('{}');
