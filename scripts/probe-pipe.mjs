// probe-pipe.mjs — Milestone 2 READ-ONLY proof for the Codex MCP Bridge.
// Runs ON the Windows host (Windows). Enumerates \\.\pipe\, probes codex-app-tools-* /
// codex-browser-use-* candidates with JSON-RPC tools/list, and — if a host
// exposing send_message_to_thread in namespace codex_app is found — calls
// list_threads (and list_projects) via tools/call. NO messages are sent and
// no mutating tool is invoked. Protocol shapes adapted from the user's Codex
// Anywhere fork: src/connector/desktop-native-pipe.ts + codex-desktop.ts
// (4-byte LE length-prefixed JSON-RPC, 8 MiB cap).
import net from 'node:net';
import { readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 8 * 1024 * 1024;
const CALLER = process.env.PROBE_CALLER_THREAD_ID; // a disposable test thread id, supplied by the operator
if (!CALLER) { console.error('PROBE_CALLER_THREAD_ID is required'); process.exit(2); }

function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

class PipeClient {
  constructor(path) { this.path = path; this.buf = Buffer.alloc(0); this.pending = new Map(); this.nextId = 0; this.sock = null; }
  connect(timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.path);
      this.sock = sock;
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('connect timeout')); }, timeoutMs);
      sock.once('error', (e) => { clearTimeout(timer); reject(e); });
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('error', () => {});
        resolve();
      });
    });
  }
  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 4) return;
      const len = this.buf.readUInt32LE(0);
      if (!len || len > MAX_FRAME) throw new Error('invalid frame size');
      if (this.buf.length < 4 + len) return;
      const payload = this.buf.subarray(4, 4 + len);
      this.buf = this.buf.subarray(4 + len);
      let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
      const p = this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'host error'));
      else p.resolve(msg.result);
    }
  }
  request(method, params, timeoutMs) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(encodeFrame({ jsonrpc: '2.0', id, method, params }));
    });
  }
  close() { try { this.sock?.destroy(); } catch {} }
}

function parsePayload(result) {
  for (const c of [result?.structuredContent, result?.data, result?.output]) {
    if (c && typeof c === 'object') return c;
  }
  for (const item of Array.isArray(result?.contentItems) ? result.contentItems : []) {
    if (item?.json && typeof item.json === 'object') return item.json;
    if (typeof item?.text === 'string') { try { const p = JSON.parse(item.text); if (p && typeof p === 'object') return p; } catch {} }
  }
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (typeof item?.text === 'string') { try { const p = JSON.parse(item.text); if (p && typeof p === 'object') return p; } catch {} }
    }
  }
  return null;
}

const out = { startedAt: new Date().toISOString(), callerThreadId: CALLER, pipes: {}, acceptedPipe: null, toolsList: null, listThreads: null, listProjects: null, errors: [] };

const names = await readdir('\\\\.\\pipe\\');
out.pipeCount = names.length;
out.codexPipeNames = names.filter((n) => n.startsWith('codex-'));
const prefixes = ['codex-app-tools-', 'codex-browser-use-'];
const candidates = names.filter((n) => prefixes.some((p) => n.startsWith(p)));
out.candidates = candidates;

let accepted = null;
for (const name of candidates) {
  const path = `\\\\.\\pipe\\${name}`;
  const client = new PipeClient(path);
  const rec = { pipe: name, probe: null };
  try {
    await client.connect(5000);
    const result = await client.request('tools/list', { threadStartKind: 'all' }, 5000);
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    rec.probe = {
      resultKeys: result && typeof result === 'object' ? Object.keys(result) : [],
      toolCount: tools.length,
      tools: tools.map((t) => ({
        namespace: t.namespace ?? null,
        name: t.name ?? null,
        inputProps: t.inputSchema?.properties ? Object.keys(t.inputSchema.properties) : [],
        required: t.inputSchema?.required ?? [],
      })),
    };
    const codexApp = tools.filter((t) => t.namespace === 'codex_app');
    if (codexApp.some((t) => t.name === 'send_message_to_thread')) {
      rec.accepted = true;
      if (!accepted) { accepted = { name, client }; out.acceptedPipe = name; out.toolsList = rec.probe; }
      else client.close();
    } else {
      rec.accepted = false;
      client.close();
    }
  } catch (e) {
    rec.probe = { error: String(e && e.message || e) };
    client.close();
  }
  out.pipes[name] = rec;
}

if (accepted) {
  const { client } = accepted;
  const callTool = async (tool, args, timeoutMs = 20000) => {
    const callId = `bridge-probe-${randomUUID()}`;
    const result = await client.request('tools/call', {
      arguments: args, callerSource: 'codex', callId, namespace: 'codex_app',
      threadId: CALLER, tool, turnId: callId,
    }, timeoutMs);
    return result;
  };
  try {
    const r = await callTool('list_threads', { mode: 'history', source: 'codex', hostId: 'local', limit: 50 });
    const payload = parsePayload(r);
    const rows = [...(Array.isArray(payload?.pinnedThreads) ? payload.pinnedThreads : []), ...(Array.isArray(payload?.threads) ? payload.threads : [])];
    out.listThreads = {
      success: r?.success ?? null,
      resultKeys: r && typeof r === 'object' ? Object.keys(r) : [],
      payloadKeys: payload ? Object.keys(payload) : [],
      pinnedCount: Array.isArray(payload?.pinnedThreads) ? payload.pinnedThreads.length : 0,
      threadCount: Array.isArray(payload?.threads) ? payload.threads.length : 0,
      rowKeys: rows[0] ? Object.keys(rows[0]) : [],
      statusHistogram: rows.reduce((m, t) => { const s = typeof t?.status === 'string' ? t.status : (t?.status?.type || 'unknown'); m[s] = (m[s] || 0) + 1; return m; }, {}),
      sample: rows.slice(0, 8).map((t) => ({
        id: t.id ?? null, kind: t.kind ?? null,
        status: typeof t?.status === 'string' ? t.status : (t?.status?.type ?? null),
        hostId: t.hostId ?? null, projectId: t.projectId ?? null,
        title: typeof t.title === 'string' ? t.title.slice(0, 80) : null,
      })),
    };
  } catch (e) { out.errors.push('list_threads: ' + String(e && e.message || e)); }
  try {
    const r = await callTool('list_projects', {});
    const payload = parsePayload(r);
    const projects = Array.isArray(payload?.projects) ? payload.projects : [];
    out.listProjects = {
      success: r?.success ?? null,
      projectCount: projects.length,
      sample: projects.slice(0, 8).map((p) => ({ projectId: p.projectId ?? null, label: typeof p.label === 'string' ? p.label.slice(0, 60) : null, kind: p.projectKind ?? null, hostId: p.hostId ?? null })),
    };
  } catch (e) { out.errors.push('list_projects: ' + String(e && e.message || e)); }
  client.close();
}

out.finishedAt = new Date().toISOString();
console.log(JSON.stringify(out, null, 1));
