#!/usr/bin/env node
import { observeNativeDecision, readBoundedStdin } from './lib/decision-bridge.mjs';

try {
  const input = readBoundedStdin(2 * 1024 * 1024, 'Decision completion event exceeds its bound');
  process.stdout.write(`${JSON.stringify(await observeNativeDecision(JSON.parse(input)))}\n`);
} catch (error) {
  // Observation failure never grants authority. Record reports missing evidence.
  process.stdout.write(`${JSON.stringify({ observed: false, reason: error.message })}\n`);
}
