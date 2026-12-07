// Deploy helper+core to the Windows host, then run a zero-token MCP regression:
// list_threads + rollout read via the real MCP server.
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const SS = './scripts/host-ssh.sh', SC = './scripts/host-scp.sh';
await run(SS, ['powershell -NoProfile -Command "Remove-Item -Recurse -Force $env:USERPROFILE\\codex-mcp-bridge\\core -ErrorAction SilentlyContinue"']).catch(()=>{});
await run(SS, ['mkdir %USERPROFILE%\\codex-mcp-bridge\\core 2>nul & exit 0']);
for (const f of ['pipe-client.mjs','ws-client.mjs','rollout.mjs']) await run(SC, [`src/helper/core/${f}`, `codex-mcp-bridge/core/${f}`]);
await run(SC, ['src/helper/bridge-helper.mjs', 'codex-mcp-bridge/bridge-helper.mjs']);
const { stdout: check } = await run(SS, ['findstr /c:"FrameReader" %USERPROFILE%\\codex-mcp-bridge\\core\\pipe-client.mjs | find /c "FrameReader"']);
console.log('deployed; FrameReader refs in deployed core:', check.trim().split('\n').pop());

const srv = spawn('node', ['src/server/mcp-server.mjs'], { stdio: ['pipe','pipe','pipe'] });
let buf = ''; const waiters = new Map(); let nid = 0;
srv.stdout.on('data', (c) => { buf += c; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i+1); if (!line.trim()) continue; const m = JSON.parse(line); if (m.id != null && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); } } });
const call = (method, params) => new Promise((res) => { const id = ++nid; waiters.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mvp-regress', version: '1.0' } });
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const list = await call('tools/call', { name: 'codex_list_threads', arguments: { limit: 3 } });
const threads = JSON.parse(list.result.content[0].text);
console.log('list_threads OK:', threads.threads?.length, 'threads; first:', threads.threads?.[0]?.id);
const sampleThread = process.env.REGRESS_THREAD_ID || threads.threads?.[0]?.id;
const roll = await call('tools/call', { name: 'codex_read_rollout', arguments: { threadId: sampleThread } });
const r = JSON.parse(roll.result.content[0].text);
console.log('rollout OK: found =', r.found, '| turnContexts =', r.turnContexts, '| originator =', r.sessionMeta?.originator);
srv.kill();
