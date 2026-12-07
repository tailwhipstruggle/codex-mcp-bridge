# Milestone 5 — Route B Spike: Shared App-Server Wiring

**Date:** 2026-12-07 · **Type:** read-only study. Nothing was started,
no token created, no configuration changed.

## Questions the spike had to answer

1. Who starts the shared app-server? 2. Where does its token live?
3. What attaches to it — Desktop, the fork, or both? 4. How does the
steering client gate itself? All four are now answered from primary
sources: the fork's `shared-app-server-controls.ts` and `config.ts`
(on-disk checkout), and `codex app-server --help` on the Windows host (0.172.0).

## Findings

**The fork is a client only — it never starts the server.** Its shared
controls are configured entirely by environment variables:

- `CODEX_SHARED_APP_SERVER_URL` — loopback enforced in code
  (`127.0.0.1` / `[::1]` only)
- `CODEX_SHARED_APP_SERVER_TOKEN_FILE` — absolute path, required
- `CODEX_SHARED_APP_SERVER_THREAD_ID` — the one managed thread

**The server is stock Codex.** The matching server invocation is:

```
codex app-server --listen ws://127.0.0.1:<port> \
  --ws-auth capability-token --ws-token-file <absolute path>
```

The token is a capability token (32–4096 chars of `[A-Za-z0-9._~-]`,
validated client-side by regex): the server reads it from
`--ws-token-file`, the client reads the *same file* and presents it as a
Bearer token on the WebSocket handshake, then speaks official App
Server JSON-RPC (`initialize` → `thread/loaded/list` / `thread/read` /
`thread/resume` → `turn/steer` / `turn/start` / `turn/interrupt`).

**"Shared" means shared session store, not shared process with
Desktop.** The endpoint is a second app-server over the same
`%USERPROFILE%\.codex`. Threads are loaded onto it with
`thread/resume`; turns started there run there. Desktop sees the same
threads (same store) but runs its own backend. The fork's code treats
writer contention as normal: an "already has an active writer" error is
mapped to its own outcome, and its managed-thread keeper retries every
8 s "after the prior writer releases."

**The honest consequence for steering:** the fork's proven steer path
(`turn/steer` guarded by live `expectedTurnId`, `turn/interrupt` the
same way — full extraction in `docs/donor-notes.md`) applies to a turn
**running on the shared server**. A turn that Desktop's own backend is
actively running holds the writer lock, and the shared server most
likely cannot steer it mid-flight. What Route B *does* give us,
concretely:

- Start a turn on the shared server in a thread the user can watch in
  Desktop, then **steer or interrupt it mid-turn** — the capability
  `codex queue` provably lacks.
- Surface that thread's approval requests (v1: surface only).
- Drive `thread/compact/start` on idle threads.

Whether an idle Desktop thread can be *resumed* onto the shared server
while Desktop has it open (expected: yes when idle, writer error when
active) is exactly what T5 will test — on the bridge test thread.

**Current the Windows host state (checked tonight):** no Codex WebSocket endpoint
is listening (loopback listeners are a Logitech updater and
StudioMCP.exe), and no capability-token file exists under `.codex`.
Route B is greenfield, exactly as the design assumed.

## Proposed stand-up for T4/T5 (THE GATE — nothing below runs yet)

On-demand only, loopback only, killed after the test. No scheduled
task, no startup item, no persistence.

1. **Token:** generate 64 hex chars with Node's crypto on the Windows host, write
   to `C:\Users\<user>\codex-mcp-bridge\ws-token.txt` (the bridge's own
   directory, alongside the helper). The value is never printed, logged,
   or copied off the Windows host. The helper reads it in-process, as designed.
2. **Start** (detached, WMI pattern from the verified the Windows host recipe;
   logs to `codex-mcp-bridge\app-server.log`):

   ```
   codex app-server --listen ws://127.0.0.1:39177 --ws-auth capability-token --ws-token-file C:\Users\<user>\codex-mcp-bridge\ws-token.txt
   ```

   Port 39177 is arbitrary and was free at check time; it is re-checked
   before start. Binding is `127.0.0.1` only — not the tailnet address.
3. **Probe (read-only):** a new helper op connects, performs the
   `initialize` handshake, and calls `thread/loaded/list`. Success =
   Route B transport proven, zero threads touched.
4. **T5 proper** (separate report after): resume the bridge test thread
   `<thread-id>` onto the shared server, `turn/start` a deliberately
   long-running prompt, steer it mid-turn with the correct
   `expectedTurnId`, repeat with a wrong one (expect refusal), then
   interrupt a second long turn. Kill the server; delete the token file
   (or keep it for the next session — the user's call at the gate).
5. **Failure mode if the writer lock bites:** if `thread/resume` on the
   test thread fails with an active-writer error while Desktop has it
   open, T5 pivots to a thread created *by* the shared server
   (`thread/start` on a fresh `thread/resume` of a new thread) — the
   steering proof does not depend on Desktop having the thread open.

## Decision needed from the user

Approve steps 1–3 (token generation + on-demand loopback server start +
read-only probe) as one bounded test action. T5's model turns come back
for a separate nod once the probe passes, since they spend subscription
usage on the Windows host's loaded config. Keeping vs deleting the token file
after the test is also yours to say.
