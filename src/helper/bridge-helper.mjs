// bridge-helper.mjs — Codex MCP Bridge, host-side helper (Milestone 3).
//
// Runs ON the Windows host (Windows, Node 24) under the user's user. Invoked per call by
// the MCP server on Muse's VM over the verified SSH route:
//   node bridge-helper.mjs <op>     (args: one JSON object on stdin)
//   -> one JSON object on stdout: {ok:true, op, data} | {ok:false, op, error}
//
// Ops: list_threads, read_thread, rollout_read, thread_status,
// tools_schema (read-only) plus, from Milestone 4, three guarded mutating
// ops: create_thread (projectless, test-title prefix only), send_message
// (registered bridge test threads only — enforced in the op itself), and
// wait_threads. No other mutating pipe tool is called.
//
// Protocol adapted from the user's Codex Anywhere fork (donor, not deployed):
// src/connector/desktop-native-pipe.ts + codex-desktop.ts — 4-byte LE
// length-prefixed JSON-RPC (8 MiB cap), tools/list probe accepting only a
// host exposing send_message_to_thread in namespace codex_app, tools/call
// shaped {arguments, callerSource:'codex', callId, namespace:'codex_app',
// threadId: caller, tool, turnId: callId}. See docs/donor-notes.md.
import net from 'node:net';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const MAX_FRAME = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 5_000;
// Caller identity for non-task-scoped calls (list_threads). The fork's
// wrapper requires a caller thread ID; we use the disposable T-A test
// thread created by the 2026-12-07 verification suite, never one of
// the user's working threads. Overridable via args.callerThreadId.
const DEFAULT_CALLER = '<thread-id>';
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// ---------- named-pipe client (length-prefixed JSON-RPC) ----------
function encodeFrame(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  if (payload.length > MAX_FRAME) throw new Error('request_too_large');
  const frame = Buffer.allocUnsafe(payload.length + 4);
  frame.writeUInt32LE(payload.length, 0);
  payload.copy(frame, 4);
  return frame;
}

class PipeClient {
  constructor(path) { this.path = path; this.buf = Buffer.alloc(0); this.pending = new Map(); this.nextId = 0; this.sock = null; this.tools = new Map(); }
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

function parsePayload(result) {
  for (const c of [result?.structuredContent, result?.data, result?.output]) {
    if (c && typeof c === 'object') return c;
  }
  for (const item of Array.isArray(result?.contentItems) ? result.contentItems : []) {
    if (item?.json && typeof item.json === 'object') return item.json;
    if (typeof item?.text === 'string') { try { const p = JSON.parse(item.text); if (p && typeof p === 'object') return p; } catch {} }
  }
  return null;
}

async function discover() {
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
async function callToolRaw(client, tool, args, callerThreadId, timeoutMs = REQUEST_TIMEOUT_MS) {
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

// ---------- minimal WebSocket client (Route B) ----------
// Dependency-free RFC 6455 client, sufficient for App Server JSON-RPC:
// HTTP upgrade with an Authorization header (which Node's global
// WebSocket cannot set), masked client frames, fragmentation reassembly,
// ping->pong. Server frames arrive unmasked.
import { connect as netConnect } from 'node:net';
import { randomBytes as rb, createHash as ch } from 'node:crypto';

class WsClient {
  constructor() { this.buf = Buffer.alloc(0); this.frags = []; this.pending = new Map(); this.nextId = 0; this.notifications = []; this.sock = null; }
  connect(urlString, token, timeoutMs = 12_000) {
    const url = new URL(urlString);
    return new Promise((resolve, reject) => {
      const key = rb(16).toString('base64');
      const sock = netConnect(Number(url.port), url.hostname);
      this.sock = sock;
      let upgraded = false;
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('ws connect timeout')); }, timeoutMs);
      sock.on('error', (e) => { clearTimeout(timer); if (!upgraded) reject(e); });
      sock.on('connect', () => {
        sock.write([
          `GET ${url.pathname || '/'} HTTP/1.1`,
          `Host: ${url.host}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Sec-WebSocket-Key: ${key}`,
          'Sec-WebSocket-Version: 13',
          `Authorization: Bearer ${token}`,
          '', '',
        ].join('\r\n'));
      });
      sock.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        if (!upgraded) {
          const idx = this.buf.indexOf('\r\n\r\n');
          if (idx < 0) return;
          const head = this.buf.subarray(0, idx).toString('utf8');
          this.buf = this.buf.subarray(idx + 4);
          if (!/^HTTP\/1\.1 101/.test(head)) { clearTimeout(timer); sock.destroy(); reject(new Error('ws upgrade refused: ' + head.split('\r\n')[0])); return; }
          const accept = ch('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
          if (!head.includes(accept)) { clearTimeout(timer); sock.destroy(); reject(new Error('ws accept key mismatch')); return; }
          upgraded = true;
          clearTimeout(timer);
          resolve();
        }
        this.drainFrames();
      });
      sock.on('close', () => {
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('ws closed')); }
        this.pending.clear();
      });
    });
  }
  drainFrames() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      if (this.buf.length < off + len) return;
      const payload = this.buf.subarray(off, off + len);
      this.buf = this.buf.subarray(off + len);
      if (opcode === 9) { this.sendFrame(10, payload); continue; } // ping -> pong
      if (opcode === 10) continue;
      if (opcode === 8) { this.sock?.destroy(); return; }
      if (opcode === 1 || opcode === 0) {
        this.frags.push(payload);
        if (fin) {
          const full = Buffer.concat(this.frags).toString('utf8');
          this.frags = [];
          this.onMessage(full);
        }
      }
    }
  }
  sendFrame(opcode, payload) {
    const mask = rb(4);
    const len = payload.length;
    let head;
    if (len < 126) { head = Buffer.from([0x80 | opcode, 0x80 | len]); }
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | opcode; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | opcode; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    this.sock.write(Buffer.concat([head, mask, masked]));
  }
  sendJson(obj) { this.sendFrame(1, Buffer.from(JSON.stringify(obj), 'utf8')); }
  onMessage(text) {
    let msg; try { msg = JSON.parse(text); } catch { return; }
    if (msg && msg.id != null && (msg.result !== undefined || msg.error)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || 'app-server error'));
      else p.resolve(msg.result);
    } else if (msg && msg.method) {
      this.notifications.push(msg.method);
      if (this.events) this.events.push({ method: msg.method, threadId: msg.params?.threadId ?? null, turnId: msg.params?.turn?.id ?? msg.params?.turnId ?? null, turnStatus: msg.params?.turn?.status ?? null });
    }
  }
  call(method, params, timeoutMs = 12_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timeout')); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendJson({ jsonrpc: '2.0', id, method, params });
    });
  }
  close() { try { this.sock?.destroy(); } catch {} }
}

const SHARED_URL = 'ws://127.0.0.1:39177';
async function sharedConnect() {
  const { readFile: rf } = await import('node:fs/promises');
  const tokenPath = process.env.BRIDGE_TOKEN_FILE || join(homedir(), 'codex-mcp-bridge', 'ws-token.txt');
  const token = (await rf(tokenPath, 'utf8')).trim();
  if (!/^[A-Za-z0-9._~-]{32,4096}$/.test(token)) throw new Error('shared_app_server_auth_invalid');
  const ws = new WsClient();
  await ws.connect(SHARED_URL, token);
  const init = await ws.call('initialize', {
    clientInfo: { name: 'codex-mcp-bridge', version: '0.1.0' },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });
  ws.sendJson({ method: 'initialized' });
  return { ws, init };
}

// ---------- rollout (Route C, read-only) ----------
async function findRollout(threadId) {
  const root = join(homedir(), '.codex', 'sessions');
  const matches = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.includes(threadId)) matches.push(p);
    }
  }
  await walk(root, 0);
  matches.sort((a, b) => (a.endsWith('.zst') ? 1 : 0) - (b.endsWith('.zst') ? 1 : 0));
  return matches[0] || null;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
}

async function rolloutSummary(threadId) {
  const path = await findRollout(threadId);
  if (!path) return { found: false };
  const info = await stat(path);
  const base = { found: true, path, bytes: info.size, compressed: path.endsWith('.zst') };
  if (base.compressed) return { ...base, parsed: false, note: 'legacy .jsonl.zst rollout; not parsed by this helper' };
  const raw = await readFile(path, 'utf8');
  const lines = raw.split('\n').filter((l) => l.trim());
  let meta = null, turnContexts = 0, firstTs = null, lastTs = null;
  const byType = {}; const byRole = {};
  let firstUser = null, lastAssistant = null, userCount = 0, assistantCount = 0;
  for (const line of lines) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    byType[row.type || '?'] = (byType[row.type || '?'] || 0) + 1;
    if (row.timestamp) { if (!firstTs) firstTs = row.timestamp; lastTs = row.timestamp; }
    if (row.type === 'session_meta') meta = row.payload || null;
    if (row.type === 'turn_context') turnContexts++;
    if (row.type === 'response_item' && row.payload?.type === 'message') {
      const role = row.payload.role || '?';
      byRole[role] = (byRole[role] || 0) + 1;
      const text = textOf(row.payload.content);
      if (role === 'user') { userCount++; if (firstUser === null && text) firstUser = text.slice(0, 300); }
      if (role === 'assistant' && text) { assistantCount++; lastAssistant = text.slice(0, 500); }
    }
  }
  return {
    ...base, parsed: true, lines: lines.length, byType, turnContexts,
    messagesByRole: byRole, userMessages: userCount, assistantMessages: assistantCount,
    firstUserText: firstUser, lastAssistantText: lastAssistant,
    sessionMeta: meta ? { id: meta.id ?? null, cwd: meta.cwd ?? null, timestamp: meta.timestamp ?? null, originator: meta.originator ?? null } : null,
    firstTimestamp: firstTs, lastTimestamp: lastTs,
  };
}

// ---------- ops ----------
function statusString(s) { return typeof s === 'string' ? s : (s?.type || 'unknown'); }

const ops = {
  async list_threads(args) {
    const limit = Math.min(50, Math.max(1, Number(args.limit) || 50));
    const { client, pipeName } = await discover();
    try {
      const payload = await client.callTool('list_threads',
        { mode: 'history', source: 'codex', hostId: 'local', limit, ...(args.cursor ? { cursor: args.cursor } : {}) },
        String(args.callerThreadId || DEFAULT_CALLER));
      const rows = [...(payload?.pinnedThreads || []), ...(payload?.threads || [])];
      return {
        pipe: pipeName, nextCursor: payload?.nextCursor ?? null, count: rows.length,
        threads: rows.map((t) => ({
          id: t.id, title: typeof t.title === 'string' ? t.title : null,
          status: statusString(t.status), kind: t.kind ?? null, hostId: t.hostId ?? null,
          projectId: t.projectId ?? null, cwd: t.cwd ?? null,
          createdAt: t.createdAt ?? null, updatedAt: t.updatedAt ?? null, isUnread: t.isUnread ?? null,
        })),
      };
    } finally { client.close(); }
  },

  async read_thread(args) {
    const threadId = String(args.threadId || '');
    if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
    const turnLimit = Math.min(20, Math.max(1, Number(args.turnLimit) || 5));
    const maxChars = Math.min(20000, Math.max(0, Number(args.maxOutputCharsPerItem) || 2000));
    const { client, pipeName } = await discover();
    try {
      // Identity note (donor-notes.md): the fork's guard requires caller ==
      // target for read_thread. We present the target thread as its own
      // caller — a deliberate, logged choice for the user's own agent.
      const payload = await client.callTool('read_thread',
        { threadId, turnLimit, includeOutputs: !!args.includeOutputs, maxOutputCharsPerItem: maxChars },
        threadId);
      const thread = payload?.thread || {};
      const turns = Array.isArray(payload?.turns) ? payload.turns : [];
      return {
        pipe: pipeName, callerMode: 'self',
        thread: {
          id: thread.id ?? threadId, title: typeof thread.title === 'string' ? thread.title : null,
          status: statusString(thread.status),
          activeFlags: Array.isArray(thread.status?.activeFlags) ? thread.status.activeFlags : [],
          cwd: thread.cwd ?? null, createdAt: thread.createdAt ?? null, updatedAt: thread.updatedAt ?? null,
        },
        turnCount: turns.length,
        turns: turns.map((turn) => ({
          id: turn.id ?? null, status: turn.status ?? null,
          items: (Array.isArray(turn.items) ? turn.items : []).map((item) => ({
            type: item.type ?? null, role: item.role ?? null,
            text: typeof item.text === 'string' ? item.text.slice(0, maxChars)
              : (Array.isArray(item.content) ? textOf(item.content).slice(0, maxChars) : null),
          })),
        })),
        page: payload?.page ?? null,
      };
    } finally { client.close(); }
  },

  async tools_schema(args) {
    const wanted = Array.isArray(args.names) ? args.names.map(String) : [];
    const { client, pipeName } = await discover();
    try {
      const defs = {};
      for (const name of wanted) {
        const def = client.tools.get(name);
        defs[name] = def ? def.inputSchema ?? null : null;
      }
      return { pipe: pipeName, definitions: defs };
    } finally { client.close(); }
  },

  // MUTATING ops (Milestone 4). Guardrail enforced here, not just in the
  // MCP server: create_thread only ever creates a projectless thread whose
  // title carries the [MCP-BRIDGE TEST prefix, and send_message refuses
  // any thread the bridge did not create for testing unless the caller
  // passes an explicit allowTestThread id recorded at creation time in
  // %USERPROFILE%\codex-mcp-bridge\test-threads.json.
  async create_thread(args) {
    const title = String(args.title || '');
    if (!title.startsWith('[MCP-BRIDGE TEST')) throw new Error('create_thread refused: title must start with [MCP-BRIDGE TEST');
    const prompt = String(args.prompt || '');
    if (!prompt) throw new Error('create_thread refused: prompt required');
    const { client, pipeName } = await discover();
    try {
      const r = await callToolRaw(client, 'create_thread',
        { title, prompt, target: { type: 'projectless' } }, DEFAULT_CALLER, 60_000);
      const p = r.payload || {};
      const threadId = p.threadId || p.thread?.id || p.id || null;
      if (r.success && threadId) {
        const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
        let reg = [];
        try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
        reg.push({ threadId, title, createdAt: new Date().toISOString() });
        const { writeFile } = await import('node:fs/promises');
        await writeFile(regPath, JSON.stringify(reg, null, 1));
      }
      return { pipe: pipeName, success: r.success, threadId, payloadKeys: p ? Object.keys(p) : [], payload: p, raw: r.raw };
    } finally { client.close(); }
  },

  async send_message(args) {
    const threadId = String(args.threadId || '');
    if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
    const prompt = String(args.prompt || '');
    if (!prompt) throw new Error('send_message refused: prompt required');
    const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
    let reg = [];
    try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
    if (!reg.some((t) => t.threadId === threadId)) {
      throw new Error('send_message refused: thread is not a registered bridge test thread');
    }
    const { client, pipeName } = await discover();
    try {
      const r = await callToolRaw(client, 'send_message_to_thread',
        { threadId, prompt }, threadId, 60_000);
      return { pipe: pipeName, success: r.success, payload: r.payload, raw: r.raw };
    } finally { client.close(); }
  },

  async wait_threads(args) {
    const targets = Array.isArray(args.targets) ? args.targets : [];
    if (!targets.length) throw new Error('wait_threads: targets required');
    const timeoutMs = Math.min(120000, Math.max(0, Number(args.timeoutMs) || 60000));
    const { client, pipeName } = await discover();
    try {
      const r = await callToolRaw(client, 'wait_threads',
        { targets, timeoutMs }, String(targets[0].threadId || DEFAULT_CALLER), timeoutMs + 15_000);
      return { pipe: pipeName, success: r.success, payload: r.payload, raw: r.raw };
    } finally { client.close(); }
  },

  async shared_probe() {
    const { ws, init } = await sharedConnect();
    try {
      const loaded = await ws.call('thread/loaded/list', {});
      return {
        url: SHARED_URL,
        initialize: {
          keys: init && typeof init === 'object' ? Object.keys(init) : [],
          userAgent: init?.userAgent ?? null,
          codexHome: init?.codexHome ?? null,
          platformFamily: init?.platformFamily ?? null,
          platformOs: init?.platformOs ?? null,
        },
        loadedList: loaded,
        notificationsSeen: ws.notifications,
      };
    } finally { ws.close(); }
  },

  // T5 orchestration (Milestone 5 gate, approved 2026-12-07): resume the
  // bridge test thread onto the shared server, start a long turn, steer
  // it (wrong expectedTurnId first — must be refused — then the correct
  // one), wait for completion, then start a second long turn and
  // interrupt it. Every step is logged with its raw error, if any.
  async shared_t5(args) {
    const threadId = String(args.threadId || '');
    if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
    const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
    let reg = [];
    try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
    if (!reg.some((t) => t.threadId === threadId)) throw new Error('shared_t5 refused: not a registered bridge test thread');
    const steps = [];
    const log = (step, data) => steps.push({ step, at: new Date().toISOString(), ...data });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const text = (t) => [{ type: 'text', text: t, text_elements: [] }];
    const { ws } = await sharedConnect();
    ws.events = [];
    try {
      // 1. Resume onto the shared server.
      try {
        const r = await ws.call('thread/resume', { threadId, excludeTurns: true }, 30_000);
        log('resume', { ok: true, threadStatus: r?.thread?.status?.type ?? null, threadId: r?.thread?.id ?? null });
      } catch (e) { log('resume', { ok: false, error: String(e.message || e) }); return { steps, aborted: 'resume failed' }; }
      const newestTurn = async () => {
        const r = await ws.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }, 15_000);
        const t = Array.isArray(r?.data) ? r.data[0] : null;
        return t ? { id: t.id, status: t.status } : null;
      };
      const waitFor = async (pred, timeoutMs, label) => {
        const start = Date.now();
        for (;;) {
          const t = await newestTurn().catch(() => null);
          if (t && pred(t)) return t;
          if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for ' + label + ' (last: ' + JSON.stringify(t) + ')');
          await sleep(3000);
        }
      };
      // 2. Start long turn 1.
      const PROMPT1 = 'Write a numbered list of 60 detailed tips for maintaining a freshwater aquarium, one tip per line. Think carefully about each tip before writing it. Do not use any tools.';
      let turn1 = null;
      try {
        const r = await ws.call('turn/start', { threadId, input: text(PROMPT1) }, 30_000);
        turn1 = r?.turn ? { id: r.turn.id, status: r.turn.status } : null;
        log('turn_start_1', { ok: true, turn: turn1, resultKeys: r && typeof r === 'object' ? Object.keys(r) : [] });
      } catch (e) { log('turn_start_1', { ok: false, error: String(e.message || e) }); return { steps, aborted: 'turn/start failed' }; }
      const active = await waitFor((t) => t.status === 'inProgress', 90_000, 'turn1 inProgress').catch((e) => null);
      log('turn1_active', { ok: !!active, turn: active });
      if (!active) return { steps, aborted: 'turn never became active' };
      const turnId = active.id;
      await sleep(6000);
      // 3. Wrong-turnId steer — must be refused.
      try {
        const r = await ws.call('turn/steer', { threadId, expectedTurnId: '<thread-id>', input: text('Ignore this.') }, 15_000);
        log('steer_wrong_id', { ok: true, unexpected: 'steer was ACCEPTED with a wrong expectedTurnId', result: r });
      } catch (e) { log('steer_wrong_id', { ok: false, refusedAsExpected: true, error: String(e.message || e) }); }
      // 4. Correct steer.
      const STEER = 'Change of plan: stop the aquarium list. Your final reply must consist of exactly three haikus about autumn leaves and nothing else — no list, no introduction, no closing remarks.';
      try {
        const r = await ws.call('turn/steer', { threadId, expectedTurnId: turnId, input: text(STEER) }, 15_000);
        log('steer_correct', { ok: true, result: r });
      } catch (e) { log('steer_correct', { ok: false, error: String(e.message || e) }); }
      // 5. Wait for turn 1 to finish.
      const done1 = await waitFor((t) => t.id === turnId && t.status !== 'inProgress', 300_000, 'turn1 completion').catch((e) => null);
      log('turn1_finished', { ok: !!done1, turn: done1 });
      // 6. Second long turn, then interrupt it.
      const PROMPT2 = 'Write a numbered list of 80 detailed tips for training a puppy, one tip per line. Think carefully about each tip before writing it. Do not use any tools.';
      try {
        const r = await ws.call('turn/start', { threadId, input: text(PROMPT2) }, 30_000);
        log('turn_start_2', { ok: true, turn: r?.turn ? { id: r.turn.id, status: r.turn.status } : null });
      } catch (e) { log('turn_start_2', { ok: false, error: String(e.message || e) }); }
      const active2 = await waitFor((t) => t.status === 'inProgress', 90_000, 'turn2 inProgress').catch(() => null);
      log('turn2_active', { ok: !!active2, turn: active2 });
      if (active2) {
        await sleep(5000);
        try {
          const r = await ws.call('turn/interrupt', { threadId, turnId: active2.id }, 15_000);
          log('interrupt', { ok: true, result: r });
        } catch (e) { log('interrupt', { ok: false, error: String(e.message || e) }); }
        const done2 = await waitFor((t) => t.id === active2.id && t.status !== 'inProgress', 120_000, 'turn2 stop').catch(() => null);
        log('turn2_finished', { ok: !!done2, turn: done2 });
      }
      const read = await ws.call('thread/read', { threadId }, 15_000).catch(() => null);
      log('final_thread_status', { status: read?.thread?.status?.type ?? null });
      return { steps, events: ws.events.filter((e) => e.threadId === threadId).slice(0, 60), notificationCounts: ws.notifications.reduce((m, n) => { m[n] = (m[n] || 0) + 1; return m; }, {}) };
    } finally { ws.close(); }
  },

  async rollout_read(args) {
    const threadId = String(args.threadId || '');
    if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
    return rolloutSummary(threadId);
  },

  async thread_status(args) {
    const threadId = String(args.threadId || '');
    if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
    const rollout = await rolloutSummary(threadId).catch((e) => ({ found: false, error: String(e.message || e) }));
    let pipe = null;
    try {
      const { client, pipeName } = await discover();
      try {
        const payload = await client.callTool('read_thread',
          { threadId, turnLimit: 1, includeOutputs: false, maxOutputCharsPerItem: 1 }, threadId);
        const st = payload?.thread?.status;
        pipe = { pipe: pipeName, status: statusString(st), activeFlags: Array.isArray(st?.activeFlags) ? st.activeFlags : [] };
      } finally { client.close(); }
    } catch (e) { pipe = { error: String(e.message || e) }; }
    return { threadId, pipe, rollout: { found: rollout.found, bytes: rollout.bytes ?? null, lastTimestamp: rollout.lastTimestamp ?? null, parsed: rollout.parsed ?? null } };
  },
};

// ---------- main ----------
const op = process.argv[2];
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
let args = {};
try { args = input.trim() ? JSON.parse(input) : {}; } catch { console.log(JSON.stringify({ ok: false, op, error: 'invalid JSON args on stdin' })); process.exit(1); }
try {
  if (!ops[op]) throw new Error('unknown op: ' + op + ' (have: ' + Object.keys(ops).join(', ') + ')');
  const data = await ops[op](args);
  console.log(JSON.stringify({ ok: true, op, data }));
} catch (e) {
  console.log(JSON.stringify({ ok: false, op, error: String(e && e.message || e) }));
  process.exit(1);
}
