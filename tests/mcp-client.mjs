// mcp-client.mjs — minimal sequential MCP stdio test client.
// Usage: node tests/mcp-client.mjs <requests.json>
// requests.json: [{name, arguments}, ...] — each entry is one tools/call,
// awaited in order. initialize/tools-list are handled automatically.
// Prints one JSON object per call: {tool, isError, text}.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server', 'mcp-server.mjs');
const requests = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'inherit'] });
let buf = '';
const waiters = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    const w = waiters.get(msg.id);
    if (w) { waiters.delete(msg.id); w(msg); }
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('rpc timeout: ' + method)), 300_000);
    waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-client', version: '0' } });
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
for (const req of requests) {
  const res = await rpc('tools/call', { name: req.name, arguments: req.arguments || {} });
  const r = res.result || {};
  console.log(JSON.stringify({ tool: req.name, isError: !!r.isError, text: (r.content?.[0]?.text || '').slice(0, 3000) }));
}
child.kill();
process.exit(0);
