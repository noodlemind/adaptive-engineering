// Runs only in the pinned sandbox image, with the image's native Pi and AE.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createCodingTools } from '/vercel/runtimes/node24/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js';

async function callMcp({ initialize, message }) {
  const child = spawn('ae', ['mcp', 'serve', '--workspace', '/workspace', '--ae-home', '/ae-state'],
    { stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: child.stdout });
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  send(initialize);
  let negotiating = true;
  try {
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (!negotiating || message.method === 'initialize' || response.error) return response;
      negotiating = false;
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send(message);
    }
    throw new Error('Closed without an MCP response');
  } finally {
    child.stdin.end();
  }
}

const payload = JSON.parse(process.argv[2]);
try {
  const result = payload.name === 'mcp' ? await callMcp(payload)
    : await createCodingTools('/workspace').find(t => t.name === payload.name).execute(payload.id, payload.args);
  console.log(JSON.stringify({ result }));
} catch (error) {
  console.log(JSON.stringify({ error: String(error.message).slice(-8192) }));
}
