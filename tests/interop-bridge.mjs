// MVP interop, bridge side:
//   node tests/interop-bridge.mjs create           -> create shared thread
//   node tests/interop-bridge.mjs first <threadId> -> one trivial turn (materializes the rollout)
//   node tests/interop-bridge.mjs verify <threadId>-> read back turns + rollout
import { spawn } from 'node:child_process';
const srv = spawn('node', ['src/server/mcp-server.mjs'], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = ''; const waiters = new Map(); let nid = 0;
srv.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; const m = JSON.parse(line); if (m.id != null && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } });
const call = (method, params) => new Promise((res) => { const id = ++nid; waiters.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mvp-interop', version: '1.0' } });
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const tool = async (name, args) => { const r = await call('tools/call', { name, arguments: args }); return JSON.parse(r.result.content[0].text); };

const [mode, threadId] = process.argv.slice(2);
if (mode === 'create') {
  const t = await tool('codex_create_shared_thread', {});
  console.log('CREATED', t.threadId ?? t.thread?.id ?? JSON.stringify(t).slice(0, 200));
} else if (mode === 'first') {
  const t = await tool('codex_start_turn', { threadId, prompt: 'Reply with exactly: BRIDGE-FIRST-TURN' });
  console.log('FIRST-TURN', JSON.stringify(t).slice(0, 300));
  // wait for the turn to settle, then report status
  for (let i = 0; i < 60; i++) {
    const s = await tool('codex_shared_status', { threadId });
    if (s.status !== 'active' && !s.activeTurnId) { console.log('SETTLED', JSON.stringify(s).slice(0, 200)); break; }
    await new Promise((r) => setTimeout(r, 1000));
  }
} else if (mode === 'verify') {
  const read = await tool('codex_read_thread', { threadId });
  const turns = read.turns || [];
  console.log('VERIFY turns:', turns.length);
  for (const t of turns) {
    const agentTexts = (t?.items || []).filter((i) => i.type === 'agentMessage').map((i) => i.text);
    console.log('  turn', t?.id, t?.status, 'agent:', JSON.stringify(agentTexts).slice(0, 220));
  }
  const roll = await tool('codex_read_rollout', { threadId });
  console.log('VERIFY rollout lastAssistant:', JSON.stringify(roll.lastAssistantText));
}
srv.kill();
