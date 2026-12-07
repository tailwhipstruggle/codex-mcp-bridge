// session.mjs — Codex Control Core: a persistent app-server session.
//
// The per-call pattern (connect, one request, disconnect) cannot
// observe turn completion: completion is a notification
// (turn/completed) on a connection that stays open. AppServerSession
// wraps one WsClient for the life of a workflow, routes its
// notifications to any number of waiters, and offers:
//
//   waitForTurn(threadId, { turnId, timeoutMs, inactivityMs })
//
// which resolves with the completed turn. Two failure guards, both
// learned from prior art (AgentBridge hit the first in production):
//
// - Inactivity watchdog: if no notification for the waited thread
//   arrives within inactivityMs, the wait rejects with
//   `session_watchdog_inactivity`. A turn/completed event can be
//   lost; silence is ambiguous, so the error carries the last
//   activity timestamp and the caller is expected to fall back to a
//   state check (thread/read or a rollout summary) to distinguish
//   "event lost" from "turn still running quietly".
// - Overall timeout: `session_wait_timeout` after timeoutMs.
//
// If the socket closes, every pending wait rejects with
// `session_closed`. There is deliberately no auto-reconnect in this
// version: a dropped session means the server-side state is unknown,
// and callers re-establish explicitly.
//
// The session takes an already-connected WsClient (see
// connectAppServer) or builds one via AppServerSession.connect().
// Server->client requests (approvals) keep flowing to the
// onServerRequest handler given to connectAppServer; the session
// never intercepts them.

import { connectAppServer } from './ws-client.mjs';

function threadIdOf(msg) {
  return msg?.params?.threadId ?? msg?.params?.turn?.threadId ?? null;
}
function turnOf(msg) {
  return msg?.params?.turn ?? null;
}

export class AppServerSession {
  constructor(ws, { onNotification = null } = {}) {
    if (!ws) throw new Error('session_requires_client');
    this.ws = ws;
    this.closed = false;
    this.waiters = new Set();
    this.lastActivityAt = new Map();
    this.userOnNotification = onNotification;
    const prior = ws.onNotification;
    ws.onNotification = (msg) => {
      this.dispatch(msg);
      if (prior) { try { prior(msg); } catch {} }
      if (this.userOnNotification) { try { this.userOnNotification(msg); } catch {} }
    };
    ws.onClose = () => {
      this.closed = true;
      const err = new Error('session_closed');
      for (const w of [...this.waiters]) this.settle(w, err);
    };
  }

  static async connect(opts = {}) {
    const { ws, init } = await connectAppServer(opts);
    const session = new AppServerSession(ws, opts);
    session.init = init;
    return session;
  }

  dispatch(msg) {
    if (!msg || !msg.method) return;
    const tid = threadIdOf(msg);
    if (tid) this.lastActivityAt.set(tid, Date.now());
    for (const w of [...this.waiters]) {
      if (tid && tid === w.threadId) w.touch();
      if (msg.method !== 'turn/completed') continue;
      const turn = turnOf(msg);
      if (!turn || tid !== w.threadId) continue;
      if (w.turnId && turn.id !== w.turnId) continue;
      this.settle(w, null, {
        threadId: w.threadId,
        turnId: turn.id ?? w.turnId ?? null,
        status: turn.status ?? null,
        turn,
      });
    }
  }

  settle(w, err, value) {
    if (!this.waiters.has(w)) return;
    this.waiters.delete(w);
    clearTimeout(w.timeoutTimer);
    clearTimeout(w.watchdogTimer);
    if (err) w.reject(err); else w.resolve(value);
  }

  // Wait for a turn on `threadId` to complete. With `turnId`, only
  // that turn's completion settles the wait; without it, the next
  // completion on the thread does. Resolves
  // { threadId, turnId, status, turn }.
  waitForTurn(threadId, { turnId = null, timeoutMs = 600_000, inactivityMs = 120_000 } = {}) {
    if (this.closed) return Promise.reject(new Error('session_closed'));
    return new Promise((resolve, reject) => {
      const w = {
        threadId, turnId, resolve, reject,
        lastActivity: this.lastActivityAt.get(threadId) ?? Date.now(),
        timeoutTimer: null, watchdogTimer: null,
        touch: () => {
          w.lastActivity = Date.now();
          if (inactivityMs > 0) {
            clearTimeout(w.watchdogTimer);
            w.watchdogTimer = setTimeout(() => {
              const err = new Error('session_watchdog_inactivity');
              err.threadId = threadId;
              err.turnId = turnId;
              err.lastActivityAt = w.lastActivity;
              this.settle(w, err);
            }, inactivityMs);
          }
        },
      };
      if (timeoutMs > 0) {
        w.timeoutTimer = setTimeout(() => {
          const err = new Error('session_wait_timeout');
          err.threadId = threadId;
          err.turnId = turnId;
          this.settle(w, err);
        }, timeoutMs);
      }
      this.waiters.add(w);
      w.touch();
    });
  }

  // Turn lifecycle wrappers (thin pass-throughs so a workflow can
  // hold one object for both calls and waits).
  async startTurn(threadId, input, opts = {}) {
    const res = await this.ws.call('turn/start', { threadId, input, ...opts });
    return res?.turn ?? res;
  }
  async steerTurn(threadId, turnId, input) {
    return this.ws.call('turn/steer', { threadId, expectedTurnId: turnId, input });
  }
  async interruptTurn(threadId, turnId) {
    return this.ws.call('turn/interrupt', { threadId, turnId });
  }

  close() {
    this.ws.close();
  }
}
