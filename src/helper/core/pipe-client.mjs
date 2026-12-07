// pipe-client.mjs — Codex Control Core: Codex Desktop app-tools pipe.
// Length-prefixed (4-byte LE) JSON-RPC over the Windows named pipes the
// Desktop backend exposes; discovery probes tools/list and accepts only
// a host exposing send_message_to_thread in namespace codex_app.
// Protocol provenance: the user's Codex Anywhere fork
// (src/connector/desktop-native-pipe.ts + codex-desktop.ts).
// Extracted verbatim from the Codex MCP Bridge helper, 2026-12-07.
import net from 'node:net';
import { readdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 8 * 1024 * 1024;
export const MAX_FRAME_BYTES = MAX_FRAME;
const REQUEST_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;

// ---------- named-pipe client (length-prefixed JSON-RPC) ----------
export function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  if (payload.length > MAX_FRAME) throw new Error('request_too_large');
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

// Incremental length-prefixed frame reader: feed arbitrary chunks,
// receive one Buffer per complete frame body. Rejects a zero or
// oversize length header before allocating the body. API mirrors the
// Codex Anywhere fork's NativeFrameReader so both consumers share one
// implementation (the fork's reader was the donor for this port).
export class FrameReader {
  constructor(maxBytes = MAX_FRAME) {
    this.maxBytes = maxBytes;
    this.header = Buffer.alloc(4);
    this.headerBytes = 0;
    this.body = null;
    this.bodyBytes = 0;
  }
  clear() { this.headerBytes = 0; this.body = null; this.bodyBytes = 0; }
  push(chunk, consume) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!this.body) {
        const count = Math.min(4 - this.headerBytes, chunk.length - offset);
        chunk.copy(this.header, this.headerBytes, offset, offset + count);
        this.headerBytes += count; offset += count;
        if (this.headerBytes < 4) return;
        const length = this.header.readUInt32LE(0);
        if (!length || length > this.maxBytes) { this.clear(); throw new Error('invalid frame size'); }
        this.body = Buffer.allocUnsafe(length);
      }
      const count = Math.min(this.body.length - this.bodyBytes, chunk.length - offset);
      chunk.copy(this.body, this.bodyBytes, offset, offset + count);
      this.bodyBytes += count; offset += count;
      if (this.bodyBytes === this.body.length) {
        const body = this.body;
        this.clear();
        if (!consume(body)) return;
      }
    }
  }
}

export class PipeClient {
  constructor(path) { this.path = path; this.frames = new FrameReader(MAX_FRAME); this.pending = new Map(); this.nextId = 0; this.sock = null; this.tools = new Map(); }
  connect(timeoutMs) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection(this.path);
      this.sock = sock;
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('connect timeout')); }, timeoutMs);
      sock.once('error', (e) => { clearTimeout(timer); reject(e); });
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.on('data', (c) => this.onData(c));
        sock.on('error', () => {});
        resolve();
      });
    });
  }
  onData(chunk) {
    this.frames.push(chunk, (payload) => {
      let msg; try { msg = JSON.parse(payload.toString('utf8')); } catch { return true; }
      const p = this.pending.get(msg.id);
      if (!p) return true;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'host error'));
      else p.resolve(msg.result);
      return true;
    });
  }
  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout (outcome unknown)')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sock.write(encodeFrame({ jsonrpc: '2.0', id, method, params }));
    });
  }
  async probe(timeoutMs = PROBE_TIMEOUT_MS) {
    await this.connect(timeoutMs);
    const result = await this.request('tools/list', { threadStartKind: 'all' }, timeoutMs);
    const tools = Array.isArray(result?.tools) ? result.tools : [];
    this.tools = new Map(tools.filter((t) => t.namespace === 'codex_app' && typeof t.name === 'string').map((t) => [t.name, t]));
    return this.tools.has('send_message_to_thread');
  }
  async callTool(tool, args, callerThreadId, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (!this.tools.has(tool)) throw new Error('desktop_tool_unavailable:' + tool);
    const callId = `bridge-${randomUUID()}`;
    const result = await this.request('tools/call', {
      arguments: args, callerSource: 'codex', callId, namespace: 'codex_app',
      threadId: callerThreadId, tool, turnId: callId,
    }, timeoutMs);
    if (result?.success !== true) throw new Error('desktop_tool_failed:' + tool);
    return parsePayload(result);
  }
  close() { try { this.sock?.destroy(); } catch {} }
}

export function parsePayload(result) {
  for (const c of [result?.structuredContent, result?.data, result?.output]) {
    if (c && typeof c === 'object') return c;
  }
  for (const item of Array.isArray(result?.contentItems) ? result.contentItems : []) {
    if (item?.json && typeof item.json === 'object') return item.json;
    if (typeof item?.text === 'string') { try { const p = JSON.parse(item.text); if (p && typeof p === 'object') return p; } catch {} }
  }
  return null;
}

export async function discoverAppToolsPipe() {
  // Test override (T6 drills): pin a specific pipe name, e.g. a dead one,
  // to exercise the fail-closed path without touching Desktop.
  if (process.env.BRIDGE_PIPE_NAME) {
    const name = process.env.BRIDGE_PIPE_NAME;
    return { client: new PipeClient(`\\\\.\\pipe\\${name}`), pipeName: name };
  }
  const names = await readdir('\\\\.\\pipe\\').catch(() => { throw new Error('desktop_app_unavailable'); });
  for (const prefix of ['codex-app-tools-', 'codex-browser-use-']) {
    for (const name of names.filter((n) => n.startsWith(prefix))) {
      const client = new PipeClient(`\\\\.\\pipe\\${name}`);
      try {
        if (await client.probe()) return { client, pipeName: name };
      } catch {}
      client.close();
    }
  }
  throw new Error('desktop_app_unavailable: no qualifying app-tools pipe');
}

// Raw tools/call for the Milestone 4 ops, whose result shapes were not
// fully known in advance. Returns the payload (parsePayload) plus a
// bounded raw dump for diagnosis.
export async function callToolRaw(client, tool, args, callerThreadId, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!client.tools.has(tool)) throw new Error('desktop_tool_unavailable:' + tool);
  const callId = `bridge-${randomUUID()}`;
  const result = await client.request('tools/call', {
    arguments: args, callerSource: 'codex', callId, namespace: 'codex_app',
    threadId: callerThreadId, tool, turnId: callId,
  }, timeoutMs);
  return {
    success: result?.success ?? null,
    resultKeys: result && typeof result === 'object' ? Object.keys(result) : [],
    payload: parsePayload(result),
    raw: JSON.stringify(result ?? null).slice(0, 6000),
  };
}

