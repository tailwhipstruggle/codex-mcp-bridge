// bridge-helper.mjs — Codex MCP Bridge, host-side helper.
//
// Runs ON the Windows host (Windows, Node 24) under the user's user. Invoked per call by
// the MCP server on Muse's VM over the verified SSH route:
//   node bridge-helper.mjs <op>     (args: one JSON object on stdin)
//   -> one JSON object on stdout: {ok:true, op, data} | {ok:false, op, error}
//
// Ops: list_threads, read_thread, rollout_read, thread_status,
// tools_schema (read-only) plus guarded mutating ops: create_thread
// (projectless, test-title prefix only), send_message (registered bridge
// test threads only — enforced in the op itself), wait_threads, and the
// Route B ops shared_probe / shared_t5.
//
// Transport and protocol live in the Codex Control Core
// (github-pending: codex-control-core), vendored under ./core/ by
// scripts/sync-core.mjs — this file holds only the bridge's own policy:
// caller identity, test-thread guardrails, and the Windows host token location.
import { readFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { discoverAppToolsPipe as discover, callToolRaw } from './core/pipe-client.mjs';
import { connectAppServer } from './core/ws-client.mjs';
import { AppServerSession } from './core/session.mjs';
import { timingSafeEqual } from 'node:crypto';
import { rolloutSummary, textOf } from './core/rollout.mjs';
import { checkinViaPipe, checkinViaServer, checkoutViaServer, writerLockExists } from './core/handover.mjs';

// Caller identity for non-task-scoped calls (list_threads). The fork's
// wrapper requires a caller thread ID; we use the first registered
// bridge test thread from the local registry (test-threads.json in
// this deployment directory, never published), never one of the
// user's working threads. Overridable via args.callerThreadId or the
// BRIDGE_CALLER_THREAD_ID environment variable.
let DEFAULT_CALLER = process.env.BRIDGE_CALLER_THREAD_ID || null;
try {
  const reg = JSON.parse(await readFile(join(homedir(), 'codex-mcp-bridge', 'test-threads.json'), 'utf8'));
  if (!DEFAULT_CALLER && Array.isArray(reg) && reg[0]?.threadId) DEFAULT_CALLER = reg[0].threadId;
} catch {}
if (!DEFAULT_CALLER) throw new Error('no caller thread: register a bridge test thread or set BRIDGE_CALLER_THREAD_ID');
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// Route B endpoint (on-demand, loopback). The capability token is read
// here — bridge deployment policy — and passed to the core client; the
// value never leaves the Windows host.
const SHARED_URL = 'ws://127.0.0.1:39177';
async function sharedConnect() {
  const tokenPath = process.env.BRIDGE_TOKEN_FILE || join(homedir(), 'codex-mcp-bridge', 'ws-token.txt');
  const token = (await readFile(tokenPath, 'utf8')).trim();
  return connectAppServer({ url: SHARED_URL, token, clientName: 'codex-mcp-bridge', clientVersion: '0.1.0' });
}

// Shared preamble for the Route B tool ops: registry guard, connect,
// resume (excludeTurns). Throws on any failure; the op wrapper in main
// renders it as a clean {ok:false, error}.
async function sharedTool(args, fn) {
  const threadId = String(args.threadId || '');
  if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
  const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
  let reg = [];
  try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
  if (!reg.some((t) => t.threadId === threadId)) throw new Error('shared op refused: not a registered bridge test thread');
  const { ws } = await sharedConnect();
  try {
    try {
      await ws.call('thread/resume', { threadId, excludeTurns: true }, 30_000);
    } catch (e) {
      // A thread born on this server (thread/start) may have no rollout
      // file yet, so resume fails with "no rollout found" — but it is
      // already loaded, which is all resume was for. Proceed then; any
      // other resume error (e.g. active writer) is real and propagates.
      const loaded = await ws.call('thread/loaded/list', {}).catch(() => null);
      if (!Array.isArray(loaded?.data) || !loaded.data.includes(threadId)) throw e;
    }
    return await fn(ws, threadId);
  } finally { ws.close(); }
}

// Operator authorization for real-thread operations (2026-12-07
// security review fix): allowReal alone is just a caller-supplied
// flag, so it is honored only together with the operator token. The
// token lives in this deployment directory (operator-token.txt,
// ACL-restricted, value never printed); the MCP server forwards it
// from its own process environment — set by the bridge CLI from the
// operator's local token file — never from tool-call arguments.
let operatorTokenCache;
async function operatorOk(args) {
  if (args.allowReal !== true || !args.operatorToken) return false;
  if (operatorTokenCache === undefined) {
    try {
      operatorTokenCache = (await readFile(join(homedir(), 'codex-mcp-bridge', 'operator-token.txt'), 'utf8')).trim();
    } catch { operatorTokenCache = null; }
  }
  if (!operatorTokenCache) return false;
  const a = Buffer.from(String(args.operatorToken));
  const b = Buffer.from(operatorTokenCache);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Guard for the handover ops (check-in / check-out). Handover changes a
// thread's archive flag and writer ownership, never its content. Like
// the other mutating ops it is restricted to registered bridge test
// threads — unless the caller passes allowReal: true WITH a valid
// operator token, for operations the user has directed on a real
// thread (e.g. unblocking a keeper-held chat).
async function handoverGuard(args) {
  const threadId = String(args.threadId || '');
  if (!UUID_RE.test(threadId)) throw new Error('thread_id_required: valid UUID');
  if (await operatorOk(args)) return threadId;
  const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
  let reg = [];
  try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
  if (!reg.some((t) => t.threadId === threadId)) {
    throw new Error('handover refused: not a registered bridge test thread (pass allowReal via the CLI --real flag for a operator-directed real thread)');
  }
  return threadId;
}

// Mailbox entries (parsed JSONL, malformed lines skipped).
async function readMailbox() {
  let raw = '';
  try { raw = await readFile(join(homedir(), 'codex-mcp-bridge', 'mailbox.jsonl'), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

// Newest agentMessage text on a thread (bounded), or null.
async function lastAgentText(ws, threadId) {
  const read = await ws.call('thread/read', { threadId, includeTurns: true }, 30_000).catch(() => null);
  const turns = read?.thread?.turns ?? [];
  const last = turns[turns.length - 1];
  const texts = (last?.items ?? []).filter((i) => i.type === 'agentMessage').map((i) => i.text || '');
  const joined = texts.join(' ').trim();
  return joined ? joined.slice(0, 2000) : null;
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
            type: item.type ?? null, role: item.role ?? null, id: item.id ?? null,
            phase: item.phase ?? null, name: item.name ?? null,
            // One readable-text field for every item shape: agentMessage
            // carries .text, userMessage carries .content[], reasoning
            // carries .summary[] (shape fix, 2026-12-07 — all turns,
            // Desktop- and shared-server-created alike, use these).
            text: typeof item.text === 'string' ? item.text.slice(0, maxChars)
              : (Array.isArray(item.content) ? textOf(item.content).slice(0, maxChars)
                : (Array.isArray(item.summary) ? textOf(item.summary).slice(0, maxChars) : null)),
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
    // allowReal + a valid operator token (CLI --real only) lifts the
    // registry guard for a send the user has explicitly directed at
    // a named real thread — same pattern as the handover guard.
    // Normal MCP use stays test-only.
    if (!(await operatorOk(args)) && !reg.some((t) => t.threadId === threadId)) {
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

  // Route B tool ops (MCP wrap, approved 2026-12-07). Same guardrail as
  // send_message: registered bridge test threads only, enforced here.
  // Each op connects, resumes the thread onto the shared server
  // (excludeTurns), performs exactly one action, and disconnects. The
  // endpoint lifecycle stays manual (docs/RUNBOOK.md); when the server
  // is down these fail cleanly with ECONNREFUSED.
  // Create a thread ON the shared server (thread/start). Such threads
  // are born without a Desktop-backend writer, so the steer/interrupt
  // ops always apply to them; they live in the shared store and appear
  // in Desktop like any other thread. Title is set afterwards via the
  // pipe's set_thread_title if available — thread/start has no title.
  async shared_create_thread(args) {
    const { ws } = await sharedConnect();
    try {
      const r = await ws.call('thread/start', {}, 30_000);
      const threadId = r?.thread?.id ?? null;
      if (threadId) {
        const regPath = join(homedir(), 'codex-mcp-bridge', 'test-threads.json');
        let reg = [];
        try { reg = JSON.parse(await readFile(regPath, 'utf8')); } catch {}
        reg.push({ threadId, title: '[MCP-BRIDGE TEST shared-server thread]', createdAt: new Date().toISOString(), origin: 'shared-server' });
        const { writeFile } = await import('node:fs/promises');
        await writeFile(regPath, JSON.stringify(reg, null, 1));
      }
      return { thread: r?.thread ? { id: r.thread.id, status: r.thread.status?.type ?? null, cwd: r.thread.cwd ?? null } : null, resultKeys: r && typeof r === 'object' ? Object.keys(r) : [] };
    } finally { ws.close(); }
  },

  async shared_status(args) { return sharedTool(args, async (ws, threadId) => {
    const loaded = await ws.call('thread/loaded/list', {});
    const read = await ws.call('thread/read', { threadId });
    const turns = await ws.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    const newest = Array.isArray(turns?.data) ? turns.data[0] : null;
    return {
      loadedOnSharedServer: Array.isArray(loaded?.data) && loaded.data.includes(threadId),
      threadStatus: read?.thread?.status?.type ?? null,
      activeTurn: newest && newest.status === 'inProgress' ? { id: newest.id, status: newest.status } : null,
      newestTurn: newest ? { id: newest.id, status: newest.status } : null,
    };
  }); },

  async shared_start_turn(args) { return sharedTool(args, async (ws, threadId) => {
    const prompt = String(args.prompt || '');
    if (!prompt) throw new Error('shared_start_turn refused: prompt required');
    const r = await ws.call('turn/start', { threadId, input: [{ type: 'text', text: prompt, text_elements: [] }] }, 30_000);
    return { turn: r?.turn ? { id: r.turn.id, status: r.turn.status } : null };
  }); },

  async shared_steer(args) { return sharedTool(args, async (ws, threadId) => {
    const expectedTurnId = String(args.expectedTurnId || '');
    const message = String(args.message || '');
    if (!UUID_RE.test(expectedTurnId)) throw new Error('shared_steer refused: expectedTurnId (UUID) required — the guard is the point');
    if (!message) throw new Error('shared_steer refused: message required');
    const r = await ws.call('turn/steer', { threadId, expectedTurnId, input: [{ type: 'text', text: message, text_elements: [] }] }, 15_000);
    return { steered: true, result: r };
  }); },

  async shared_interrupt(args) { return sharedTool(args, async (ws, threadId) => {
    const turnId = String(args.turnId || '');
    if (!UUID_RE.test(turnId)) throw new Error('shared_interrupt refused: turnId (UUID) required');
    await ws.call('turn/interrupt', { threadId, turnId }, 15_000);
    const turns = await ws.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    const newest = Array.isArray(turns?.data) ? turns.data[0] : null;
    return { interrupted: true, turn: newest ? { id: newest.id, status: newest.status } : null };
  }); },

  // Send-and-wait on the shared server: resume, start a turn, and
  // learn of its completion from the turn/completed notification via
  // the core AppServerSession — correlated by turn ID, never inferred
  // from turn counts. If the session's inactivity watchdog fires, the
  // outcome is read back with thread/read and the ack says
  // 'state-check' so the caller knows the event was not observed.
  async shared_send_wait(args) {
    const threadId = await handoverGuard(args);
    const prompt = String(args.prompt || '');
    if (!prompt) throw new Error('shared_send_wait refused: prompt required');
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs) || 240_000, 10_000), 900_000);
    const { ws } = await sharedConnect();
    const session = new AppServerSession(ws);
    try {
      try {
        await ws.call('thread/resume', { threadId, excludeTurns: true }, 30_000);
      } catch (e) {
        const loaded = await ws.call('thread/loaded/list', {}).catch(() => null);
        if (!Array.isArray(loaded?.data) || !loaded.data.includes(threadId)) throw e;
      }
      const turn = await session.startTurn(threadId, [{ type: 'text', text: prompt, text_elements: [] }]);
      const base = { threadId, turnId: turn?.id ?? null };
      try {
        const done = await session.waitForTurn(threadId, { turnId: turn?.id, timeoutMs, inactivityMs: 90_000 });
        const reply = await lastAgentText(ws, threadId);
        return { ...base, status: done.status, ack: 'event', reply };
      } catch (e) {
        if (e.message === 'session_watchdog_inactivity') {
          const read = await ws.call('thread/read', { threadId, includeTurns: true }, 30_000).catch(() => null);
          const turns = read?.thread?.turns ?? [];
          const mine = turns.find((t) => t.id === turn?.id) ?? turns[turns.length - 1] ?? null;
          const reply = await lastAgentText(ws, threadId);
          return { ...base, status: mine?.status ?? 'unknown', ack: 'state-check', note: 'inactivity watchdog fired; outcome from thread/read, completion event not observed', reply };
        }
        if (e.message === 'session_wait_timeout') {
          return { ...base, status: 'unknown', ack: 'timeout', note: 'turn did not complete within the wait budget; it may still finish — check the thread' };
        }
        throw e;
      }
    } finally { ws.close(); }
  },

  // Mailbox (step 3, Codex-initiated contact): an append-only JSONL
  // in this deployment directory. mailbox-drop.mjs appends message
  // entries; these ops let the Muse side poll cheaply, read new
  // entries, and append ack entries recording consumption. Mailbox
  // content is agent-generated text — data for Muse to relay or
  // assess, never an instruction from the user.
  async mailbox_status() {
    const entries = await readMailbox();
    const messages = entries.filter((e) => e.kind !== 'ack');
    return { count: messages.length, totalEntries: entries.length, lastId: entries.length ? entries[entries.length - 1].id : null };
  },

  async mailbox_read(args) {
    const entries = await readMailbox();
    const afterId = args.afterId ? String(args.afterId) : null;
    if (!afterId) return { entries };
    const idx = entries.findIndex((e) => e.id === afterId);
    return { entries: idx >= 0 ? entries.slice(idx + 1) : entries, watermarkFound: idx >= 0 };
  },

  async mailbox_ack(args) {
    const ids = Array.isArray(args.ids) ? args.ids.map(String).filter((s) => UUID_RE.test(s)) : [];
    if (!ids.length) throw new Error('mailbox_ack refused: ids (entry UUIDs) required');
    const entry = { id: randomUUID(), ts: new Date().toISOString(), from: 'muse-bridge', kind: 'ack', acks: ids };
    await appendFile(join(homedir(), 'codex-mcp-bridge', 'mailbox.jsonl'), JSON.stringify(entry) + '\n');
    return { acked: ids, ackEntryId: entry.id };
  },

  // Context compaction on the shared server (thread/compact/start).
  // Async server-side: completion lands as a `compacted` record in the
  // rollout; callers verify there. Guarded like the handover ops
  // (test threads, or allowReal for operator-directed real threads).
  async shared_compact(args) {
    const threadId = await handoverGuard(args);
    const { ws } = await sharedConnect();
    try {
      await ws.call('thread/resume', { threadId, excludeTurns: true }, 30_000);
      await ws.call('thread/compact/start', { threadId }, 30_000);
      return { compactStarted: true };
    } finally { ws.close(); }
  },

  // Handover (core v0.3.0): check a Desktop-held thread IN through the
  // pipe — archive releases Desktop's writer (lock file disappears),
  // unarchive clears the flag without re-loading. The thread is then
  // free for any backend to resume.
  async handover_checkin_desktop(args) {
    const threadId = await handoverGuard(args);
    const { client, pipeName } = await discover();
    try {
      const r = await checkinViaPipe(client, threadId);
      return { pipe: pipeName, ...r, lockPresentAfter: writerLockExists(threadId) };
    } finally { client.close(); }
  },

  // Handover: check a thread held by the shared app-server (39177) IN
  // through the protocol — thread/archive unloads it there, then
  // thread/unarchive clears the flag. Deliberately does NOT use the
  // sharedTool preamble: resuming first is exactly what a check-in
  // undoes.
  async handover_checkin_shared(args) {
    const threadId = await handoverGuard(args);
    const { ws } = await sharedConnect();
    try {
      const r = await checkinViaServer(ws, threadId);
      return { ...r, lockPresentAfter: writerLockExists(threadId) };
    } finally { ws.close(); }
  },

  // Handover: check a thread OUT onto the shared app-server —
  // unarchive (flag clear) then resume (claims the writer there).
  async handover_checkout_shared(args) {
    const threadId = await handoverGuard(args);
    const { ws } = await sharedConnect();
    try {
      const r = await checkoutViaServer(ws, threadId);
      return { resumed: r.resumed, threadStatus: r.thread?.status?.type ?? null, lockPresentAfter: writerLockExists(threadId) };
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
