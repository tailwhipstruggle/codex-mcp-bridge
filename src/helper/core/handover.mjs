// handover.mjs — check-in / check-out for Codex threads across backends.
//
// A thread's writer is held by whichever app-server backend has it
// loaded (Desktop's private backend, or a shared app-server). There is
// no force/steal in the protocol, but archive is a clean release:
// archiving a thread on its holding backend unloads it there (the
// on-disk writer-lock file disappears), and unarchiving only clears
// the flag — it does not load the thread anywhere. So:
//
//   check-in  (holder releases): archive -> confirm release -> unarchive
//   check-out (taker claims):    unarchive -> resume
//
// Proven live 2026-12-07 in both directions (Desktop pipe <-> shared
// app-server) on a disposable thread. Handover works on idle threads:
// the backends refuse to archive a thread with a running turn.
//
// The functions take already-connected clients (PipeClient for the
// Desktop backend, WsClient for a shared app-server) so the core stays
// transport-only; callers own connection lifecycle and credentials.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function codexHome(env = process.env) {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

export function writerLockPath(threadId, home = codexHome()) {
  return join(home, 'thread-writer-locks', `${threadId}.lock`);
}

export function writerLockExists(threadId, home = codexHome()) {
  return existsSync(writerLockPath(threadId, home));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Poll the writer-lock file until it reaches the wanted presence.
// The lock file is written by Desktop's backend; shared app-servers
// arbitrate through it too (a resume elsewhere is refused while it
// exists). Returns true when the wanted state is observed.
export async function waitForWriterLock(threadId, { present, timeoutMs = 15_000, pollMs = 250, home = codexHome() } = {}) {
  const t0 = Date.now();
  for (;;) {
    if (writerLockExists(threadId, home) === present) return true;
    if (Date.now() - t0 >= timeoutMs) return false;
    await sleep(pollMs);
  }
}

// Check in a Desktop-held thread through the app-tools pipe.
// On unconfirmed release the thread is unarchived again (status quo)
// and `handover_release_unconfirmed` is thrown. If the release landed
// but the final unarchive fails, `handover_released_but_archived` is
// thrown — the thread is free, just flagged archived, and any client
// can unarchive it.
export async function checkinViaPipe(client, threadId, opts = {}) {
  await client.callTool('set_thread_archived', { threadId, archived: true, source: 'codex' }, threadId);
  const released = await waitForWriterLock(threadId, { present: false, ...opts });
  if (!released) {
    await client.callTool('set_thread_archived', { threadId, archived: false, source: 'codex' }, threadId).catch(() => {});
    throw new Error('handover_release_unconfirmed');
  }
  try {
    await client.callTool('set_thread_archived', { threadId, archived: false, source: 'codex' }, threadId);
  } catch {
    throw new Error('handover_released_but_archived');
  }
  return { released: true, via: 'pipe' };
}

// Check in a thread held by a shared app-server: thread/archive
// unloads it there (verified against thread/loaded/list), then
// thread/unarchive clears the flag without loading it. On
// unconfirmed release the archive is rolled back (best-effort
// unarchive, restoring the status quo) before
// `handover_release_unconfirmed` is thrown — the same contract as
// checkinViaPipe. Without the rollback a failed check-in would
// leave the thread archived and invisible even though its holder
// never released it.
export async function checkinViaServer(ws, threadId) {
  await ws.call('thread/archive', { threadId });
  const loaded = await ws.call('thread/loaded/list', {});
  const ids = loaded?.data ?? loaded ?? [];
  if (Array.isArray(ids) && ids.includes(threadId)) {
    await ws.call('thread/unarchive', { threadId }).catch(() => {});
    throw new Error('handover_release_unconfirmed');
  }
  try {
    await ws.call('thread/unarchive', { threadId });
  } catch {
    throw new Error('handover_released_but_archived');
  }
  return { released: true, via: 'app-server' };
}

// Check out a thread onto a shared app-server: clear any archive flag,
// then resume (which claims the writer there). Resume is the real
// gate — if it refuses, its error is the answer.
export async function checkoutViaServer(ws, threadId) {
  let unarchiveError = null;
  try {
    await ws.call('thread/unarchive', { threadId });
  } catch (e) {
    unarchiveError = e;
  }
  try {
    const res = await ws.call('thread/resume', { threadId });
    return { resumed: true, thread: res?.thread ?? null };
  } catch (e) {
    if (unarchiveError) e.message += ` (unarchive also failed: ${unarchiveError.message})`;
    throw e;
  }
}

// Check out a thread for Desktop: Desktop claims a thread itself when
// the user opens it, so checking out to Desktop is exactly a check-in
// by the current holder plus a clear archive flag. This helper covers
// the pipe-reachable half: if Desktop's backend already holds it, do
// nothing; if it is merely flagged archived, clear the flag.
export async function ensureDesktopAvailable(client, threadId, home = codexHome()) {
  if (writerLockExists(threadId, home)) return { heldByDesktop: true };
  await client.callTool('set_thread_archived', { threadId, archived: false, source: 'codex' }, threadId);
  return { heldByDesktop: false, available: true };
}
