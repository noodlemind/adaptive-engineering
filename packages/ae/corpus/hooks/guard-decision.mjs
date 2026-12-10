#!/usr/bin/env node
import { guardNativeDecision, readBoundedStdin } from './lib/decision-bridge.mjs';

try {
  const bytes = readBoundedStdin(2 * 1024 * 1024, 'Native decision hook payload exceeds its bound');
  const payload = JSON.parse(bytes);
  process.stdout.write(`${JSON.stringify(await guardNativeDecision(payload))}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: `AE decision authority unavailable: ${error.message}`, continue: false })}\n`);
}
