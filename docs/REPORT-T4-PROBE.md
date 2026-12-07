# Route B Stand-Up — Steps 1–3 (Token, Server, Read-Only Probe)

**Date:** 2026-12-07 · **Result: PASS** — all three approved steps, then
the test server was stopped again, as scoped. Nothing persistent was
installed; no model turns ran; no thread was touched.

## Step 1 — Token

- Generated on the Windows host by `scripts/gen-token.mjs` (Node crypto, 32 random
  bytes → 64 hex chars) and written to
  `C:\Users\<user>\codex-mcp-bridge\ws-token.txt`.
- The value was never printed, logged, or copied off the Windows host — only its
  length (64) and path were reported.
- ACL tightened: inheritance removed, only `small:(R,W)` granted
  (`icacls` reported success).
- **Still open (the user's call):** keep the file for the T5 session or
  delete it now. It is inert while no server is running.

## Step 2 — Server start

Two launch attempts are part of the record:

1. **Node detached spawn — FAILED (instructive).** `launch-server.mjs`
   first hit `spawn EINVAL` (Node on Windows cannot spawn a `.cmd` shim
   directly), and after routing through `cmd.exe /c`, the detached child
   died when the SSH session closed despite `detached + unref`. Session
   teardown on the Windows host kills SSH-session children; noted for the runbook.
2. **WMI `Win32_Process.Create` — WORKED** (the verified the Windows host pattern).
   `scripts/start-shared-server.ps1` creates
   `run-shared-server.cmd`, which runs:

   ```
   codex app-server --listen ws://127.0.0.1:39177 --ws-auth capability-token --ws-token-file C:\Users\<user>\codex-mcp-bridge\ws-token.txt
   ```

   (`wmic` no longer exists on Windows build 26200, hence the CIM route
   via a script file with process-scoped `-ExecutionPolicy Bypass`; no
   system policy was changed.)
- Server banner in `app-server.err.log` confirms: *listening on
  ws://127.0.0.1:39177 … binds localhost only*. `netstat` showed
  `127.0.0.1:39177 LISTENING` (codex.exe). Port had been verified free
  beforehand.
- **Session note for T5:** WMI-created processes run in Session 0. A T5
  turn that spawns sandboxed commands could hit the known Session-0
  `0xC0000142` flakiness; the T5 prompts will therefore be pure-reasoning
  (no tool calls), which keeps the steering proof independent of the
  sandbox. If real tool-using turns on the shared server are ever
  wanted, starting the server from the user's interactive session is the
  cleaner posture — a future decision, not needed for T5.

## Step 3 — Read-only probe

New helper op `shared_probe` (dependency-free RFC 6455 client added to
`bridge-helper.mjs` — Node's global WebSocket cannot set the
Authorization header, so the upgrade is done by hand; the token is read
in-process on the Windows host and never leaves it):

- WebSocket upgrade with Bearer token: **accepted (101)**, accept-key
  verified.
- `initialize` → server replied: userAgent
  `codex-mcp-bridge/0.172.0 (Windows 10.0.26200; x86_64)`,
  **codexHome `C:\Users\<user>\.codex`** (the shared store, as designed),
  platform windows.
- `thread/loaded/list` → `{data: [], nextCursor: null}` — no threads
  loaded on the shared server yet, exactly as expected: Desktop threads
  arrive there only via `thread/resume`, which is T5's first move.
- One server notification observed: `remoteControl/status/changed`.

## Shutdown

`taskkill /F /T` on the WMI-created process tree — server, its cmd
parent, and children all terminated; a final `netstat` shows nothing
listening on 39177 (one TIME_WAIT remnant of the probe connection).
The Windows host is back to its prior state except: the token file (pending
the user's keep/delete call), the bridge scripts in
`%USERPROFILE%\codex-mcp-bridge\`, and two empty server log files.

## Next — T5 (separate nod required)

Restart the server the same way, then on the existing bridge test
thread `<thread-id>`:

1. `thread/resume` it onto the shared server (tests the writer-lock
   question against Desktop having it open-but-idle).
2. `turn/start` a long pure-reasoning prompt; mid-turn, `turn/steer`
   with the correct `expectedTurnId` → reply must reflect the steer.
3. Repeat steer with a deliberately wrong `expectedTurnId` → expect
   `turn_id_mismatch` refusal.
4. Start a second long turn; `turn/interrupt` → turn stops, thread idle.
5. Stop the server.

Cost: 2 model turns on the Windows host's loaded config (plus steered
continuations of the same turns). Prompts are one-paragraph reasoning
tasks with no tool use, so no sandbox exposure.
