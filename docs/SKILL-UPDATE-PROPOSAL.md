# Proposed Update — codex-coordination Skill

**Status: PROPOSAL ONLY.** Per the user's standing rule, skill changes are
deployed only on his approval. This draft lists what the bridge project
proved that the skill (last updated during the 2026-12-07 verification
pass) does not yet say.

## Additions proposed

1. **MCP bridge exists and is verified.** A dependency-free MCP server
   (VM) + the Windows host helper now provides: thread list/read/status via the
   app-tools pipe, rollout reads with Desktop closed, verified send to
   registered test threads with reserve-before-dispatch idempotency,
   and — via an on-demand shared app-server — guarded steer/interrupt
   of turns running on that server. Pointer to
   `~/workspace/projects/codex-mcp-bridge/docs/RUNBOOK.md` for
   procedures instead of duplicating them in the skill.

2. **Steering scope correction, now proven.** Steering applies to turns
   running on the shared app-server, not to turns Desktop's own backend
   is running (writer lock). An *idle* Desktop thread resumes onto the
   shared server cleanly (T5), so the practical workflow is: resume →
   start turn on the shared server → steer/interrupt with
   `expectedTurnId` equality enforced by the server.

3. **Shared app-server facts.** Stock `codex app-server --listen
   ws://127.0.0.1:<port> --ws-auth capability-token --ws-token-file
   <path>`; start via WMI `Win32_Process.Create` (SSH-session children
   die on disconnect; `wmic` is gone on build 26200); loopback only;
   token file ACL'd, value never leaves the Windows host.

4. **Cost figures (T7).** Read/status ops: 0 model tokens. Send turn:
   ~22.5K input fresh thread, ~48K with history (86% cached) — thread
   history dominates; prefer fresh threads for one-shot work.

5. **Failure signatures.** `desktop_tool_unavailable:*` (Desktop/pipe
   gone; rollout reads still answer), 401 on WS upgrade (token
   mismatch), steer mismatch error text, `dispatched` ledger state
   semantics (delivered; verification may race completion).

## Not proposed

- No change to the queue-based delegation guidance for ordinary work —
  the bridge complements it for thread ops and steering; `codex queue`
  remains the cheap path for fire-and-forget follow-ups.
- No persistent endpoint, no MCP-config registration — both remain
  separate decisions for the user.
