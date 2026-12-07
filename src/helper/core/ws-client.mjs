// ws-client.mjs — Codex Control Core: shared app-server WebSocket.
// Dependency-free RFC 6455 client sufficient for App Server JSON-RPC:
// HTTP upgrade with an Authorization header (which Node's global
// WebSocket cannot set), masked client frames, fragmentation reassembly,
// ping->pong. Server frames arrive unmasked.
// Extracted verbatim from the Codex MCP Bridge helper, 2026-12-07.
import { connect as netConnect } from 'node:net';
import { randomBytes as rb, createHash as ch } from 'node:crypto';

// ---------- minimal WebSocket client (Route B) ----------
// Dependency-free RFC 6455 client, sufficient for App Server JSON-RPC:
// HTTP upgrade with an Authorization header (which Node's global
// WebSocket cannot set), masked client frames, fragmentation reassembly,
// ping->pong. Server frames arrive unmasked.
export class WsClient {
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
        if (this.onClose) { try { this.onClose(); } catch {} }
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
      // A message with both id and method is a server->client REQUEST
      // (e.g. approval prompts). When a handler is registered it owns
      // the message; otherwise it is recorded like any notification
      // (the bridge's original behavior).
      if (msg.id != null && this.onServerRequest) { this.onServerRequest(msg); return; }
      this.notifications.push(msg.method);
      if (this.events) this.events.push({ method: msg.method, threadId: msg.params?.threadId ?? null, turnId: msg.params?.turn?.id ?? msg.params?.turnId ?? null, turnStatus: msg.params?.turn?.status ?? null });
      if (this.onNotification) this.onNotification(msg);
    }
  }
  // Answer a server->client request (see onServerRequest above).
  respond(id, result) { this.sendJson({ jsonrpc: '2.0', id, result }); }
  respondError(id, error) { this.sendJson({ jsonrpc: '2.0', id, error }); }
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

export async function connectAppServer({ url, token, clientName = 'codex-control', clientVersion = '0.4.0', onNotification = null, onServerRequest = null }) {
  if (!/^[A-Za-z0-9._~-]{32,4096}$/.test(String(token || ''))) throw new Error('app_server_auth_invalid');
  const ws = new WsClient();
  ws.onNotification = onNotification;
  ws.onServerRequest = onServerRequest;
  await ws.connect(url, token);
  const init = await ws.call('initialize', {
    clientInfo: { name: clientName, version: clientVersion },
    capabilities: { experimentalApi: true, requiredHumanApproval: true },
  });
  ws.sendJson({ method: 'initialized' });
  return { ws, init };
}
