#!/usr/bin/env node
// bridge-cli.mjs — command-line front end to the Codex MCP Bridge.
// Spawns the bridge MCP server (stdio) per invocation and calls one
// tool. This is how Muse drives the bridge from chat: no long-lived
// process, no MCP config registration needed in this environment.
//
// Usage:
//   node scripts/bridge-cli.mjs list [limit]
//   node scripts/bridge-cli.mjs read <threadId>
//   node scripts/bridge-cli.mjs rollout <threadId>
//   node scripts/bridge-cli.mjs status <threadId>           (Route B shared status)
//   node scripts/bridge-cli.mjs create-test                 (Route A test thread, pipe)
//   node scripts/bridge-cli.mjs send <threadId> <idemKey> <prompt...>
//   node scripts/bridge-cli.mjs send-wait <threadId> <idemKey> <prompt...> [--real]
//        (Route B: send on the shared server and wait for the
//        turn/completed event ack; needs the shared endpoint running)
//   node scripts/bridge-cli.mjs create-shared               (Route B thread on shared server)
//   node scripts/bridge-cli.mjs start <threadId> <prompt...>
//   node scripts/bridge-cli.mjs steer <threadId> <turnId> <text...>
//   node scripts/bridge-cli.mjs interrupt <threadId> <turnId>
//   node scripts/bridge-cli.mjs checkin-desktop <threadId> [--real]
//   node scripts/bridge-cli.mjs checkin-shared <threadId> [--real]
//   node scripts/bridge-cli.mjs checkout-shared <threadId> [--real]
// (--real lifts the helper's test-thread guard for a operator-directed
// operation on a real thread; handover changes ownership, never content.)
// Output: the tool result as JSON on stdout. Exit 1 on tool error.
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);
const joinRest = (from) => rest.slice(from).join(' ');

const COMMANDS = {
  list: () => ['codex_list_threads', { limit: Number(rest[0]) || 10 }],
  read: () => ['codex_read_thread', { threadId: rest[0] }],
  rollout: () => ['codex_read_rollout', { threadId: rest[0] }],
  status: () => ['codex_shared_status', { threadId: rest[0] }],
  'create-test': () => ['codex_create_test_thread', { title: '[MCP-BRIDGE TEST] cli', prompt: joinRest(0) || 'Reply with exactly: CLI-READY' }],
  send: () => ['codex_send_message', { threadId: rest[0], idempotencyKey: rest[1], message: rest.slice(2).filter((a) => a !== '--real').join(' '), allowReal: rest.includes('--real') }],
  'send-wait': () => ['codex_send_and_wait', { threadId: rest[0], idempotencyKey: rest[1], message: rest.slice(2).filter((a) => a !== '--real').join(' '), allowReal: rest.includes('--real') }],
  'create-shared': () => ['codex_create_shared_thread', {}],
  start: () => ['codex_start_turn', { threadId: rest[0], prompt: joinRest(1) }],
  steer: () => ['codex_steer_turn', { threadId: rest[0], expectedTurnId: rest[1], message: joinRest(2) }],
  interrupt: () => ['codex_interrupt_turn', { threadId: rest[0], turnId: rest[1] }],
  'checkin-desktop': () => ['codex_handover_checkin_desktop', { threadId: rest[0], allowReal: rest.includes('--real') }],
  'checkin-shared': () => ['codex_handover_checkin_shared', { threadId: rest[0], allowReal: rest.includes('--real') }],
  'checkout-shared': () => ['codex_handover_checkout_shared', { threadId: rest[0], allowReal: rest.includes('--real') }],
  'compact-shared': () => ['codex_compact_shared_thread', { threadId: rest[0], allowReal: rest.includes('--real') }],
  'mailbox-status': () => ['codex_mailbox_status', {}],
  'mailbox-read': () => ['codex_mailbox_read', rest[0] ? { afterId: rest[0] } : {}],
  'mailbox-ack': () => ['codex_mailbox_ack', { ids: rest }],
};

if (!COMMANDS[cmd]) {
  console.error('usage: bridge-cli.mjs <list|read|rollout|status|create-test|send|create-shared|start|steer|interrupt|checkin-desktop|checkin-shared|checkout-shared> [args]');
  process.exit(2);
}
const [toolName, args] = COMMANDS[cmd]();

// Operator authorization: with --real, the operator token is read
// from the local (never published) token file and passed to the
// server through its ENVIRONMENT — the server's only trusted source
// for it. Without the file, --real operations will be refused by the
// helper, which is the safe direction.
const env = { ...process.env };
if (args.allowReal === true) {
  try {
    env.BRIDGE_OPERATOR_TOKEN = readFileSync(join(root, 'hidden_files', 'operator-token.txt'), 'utf8').trim();
  } catch {
    console.error('warning: --real given but hidden_files/operator-token.txt is unreadable; the helper will refuse real-thread operations');
  }
}

const srv = spawn('node', [join(root, 'src/server/mcp-server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env });
let buf = ''; const waiters = new Map(); let nid = 0;
srv.stdout.on('data', (c) => {
  buf += c; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.id != null && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
  }
});
const call = (method, params) => new Promise((res) => { const id = ++nid; waiters.set(id, res); srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });

await call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bridge-cli', version: '1.0' } });
srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
const r = await call('tools/call', { name: toolName, arguments: args });
srv.kill();
const text = r.result?.content?.[0]?.text ?? JSON.stringify(r);
console.log(text);
let parsed = null; try { parsed = JSON.parse(text); } catch {}
if (r.result?.isError || parsed?.ok === false) process.exit(1);
