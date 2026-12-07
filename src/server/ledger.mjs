// ledger.mjs — Codex MCP Bridge idempotency ledger.
//
// Append-only JSONL with one entry per state transition. Mutating
// calls reserve their idempotency key BEFORE dispatch ("reserve
// before dispatch"); a repeated key returns the recorded outcome and
// never re-dispatches.
//
// Concurrency (fixed 2026-12-07 after the security review): the
// check-and-reserve step runs under an OS-level exclusive lock file
// (open 'wx'), so two bridge server processes racing the same key
// cannot both reserve it — exactly one wins; the loser sees the
// recorded entry. The lock is held only for the synchronous
// read-check-append section. A lock older than STALE_MS is treated
// as abandoned (crashed holder) and broken. State-transition appends
// after a successful reservation need no lock: only the reserver
// writes transitions for its key, and appendFileSync line writes do
// not interleave at these sizes.

import {
  appendFileSync, existsSync, readFileSync,
  openSync, closeSync, unlinkSync, statSync,
} from 'node:fs';

const STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class Ledger {
  constructor(path) {
    this.path = path;
    this.lockPath = path + '.lock';
    this.lockFd = null;
  }

  append(entry) {
    appendFileSync(this.path, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  }

  byKey() {
    const map = new Map();
    if (!existsSync(this.path)) return map;
    for (const line of readFileSync(this.path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const e = JSON.parse(line); if (e.request_id) map.set(e.request_id, e); } catch {}
    }
    return map;
  }

  acquireLock() {
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
      try {
        this.lockFd = openSync(this.lockPath, 'wx');
        return;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try {
          const st = statSync(this.lockPath);
          if (Date.now() - st.mtimeMs > STALE_MS) { unlinkSync(this.lockPath); continue; }
        } catch {}
        if (Date.now() > deadline) throw new Error('ledger_lock_timeout');
        sleepSync(25);
      }
    }
  }

  releaseLock() {
    if (this.lockFd !== null) { try { closeSync(this.lockFd); } catch {} this.lockFd = null; }
    try { unlinkSync(this.lockPath); } catch {}
  }

  // Atomically check for `key` and reserve it when absent.
  // Returns { reserved: true } or { reserved: false, existing }.
  tryReserve(key, entry) {
    this.acquireLock();
    try {
      const existing = this.byKey().get(key);
      if (existing) return { reserved: false, existing };
      this.append({ request_id: key, ...entry, state: 'reserved' });
      return { reserved: true };
    } finally {
      this.releaseLock();
    }
  }
}
