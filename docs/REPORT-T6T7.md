# T6 Failure Drills + T7 Cost Check

**Date:** 2026-12-07 · **Result: T6 PASS (all drills fail clean, no
duplicates), T7 complete.** One drill incident, disclosed first.

## Disclosure — the first dead-pipe attempt delivered a real message

The first run of drill D1 used an env-var pipe override that had been
"applied" by an edit to a function name that doesn't exist in the
helper (`discoverToolsPipe`; the real function is `discover()`), so the
override silently wasn't in the deployed code and the drill's test send
went to the **real** pipe. The message ("should never arrive") was
delivered to the disposable bridge test thread only — no other thread
was touched — and its turn replied "The message arrived." The override
was then applied to the correct function, verified present on the Windows host by
searching the deployed file, and the drill re-run properly (below).
Root cause: an edit reported success against a stale view of the file;
mitigation now in force — verify deployed content by grep before
drills that depend on a code change.

## T6 drills

**D1 — Desktop unavailable (simulated by pinning a dead pipe).**
Closing the user's actual Desktop mid-session was not done; the drill
pins `BRIDGE_PIPE_NAME` to a nonexistent pipe, exercising the same
fail-closed paths.
- `list_threads` → clean error `desktop_tool_unavailable:list_threads`
- `send_message` → clean error
  `desktop_tool_unavailable:send_message_to_thread`, **rollout turn
  count unchanged** (nothing delivered)
- `rollout_read` (Route C) answered normally throughout: 5 turn
  contexts, full counts — reads survive Desktop being gone, as designed.

**D2 — Shared endpoint stopped → steer path fails clean.**
`shared_probe` with no server listening: `connect ECONNREFUSED
127.0.0.1:39177` in ~1.4 s. No hang, no retry storm, no partial state.

**D3 — Wrong capability token → refused.**
Server started; probe pointed at a throwaway wrong-token file:
`ws upgrade refused: HTTP/1.1 401 Unauthorized`. Probe with the real
token immediately after: success. Wrong-token file deleted, server
stopped. Auth fails closed and the error is legible.

**D4 — SSH dropped mid-send (ledger `unknown` resolution), two
scenarios**, both seeded in the real ledger against the real test
thread, both driven through the actual MCP server:

- **A — drop before dispatch.** Seeded a `reserved` entry (key
  `t6-drill-a-2026-12-07`). Repeating the send under the same key
  returned the recorded state with "not resent; resolve via
  codex_read_thread" — rollout count stayed 5. State check showed no
  delivery, so the resolution was a send under a **new** key: delivered
  exactly once (count 5→6), reply exactly `T6-A-OK`.
  - Observation: that send's verification raced — `wait_threads`
  returned while the new turn was still `inProgress`, so the ledger
  recorded `dispatched` (not `verified`) with evidence showing
  `afterTurns = baseline + 1`. The turn completed seconds later. The
  ledger never overclaims; a later read closes the loop. Noted for the
  runbook: treat `dispatched` + count evidence as delivered, verify
  content on next read.
- **B — drop after dispatch (response lost).** Message delivered
  directly via the helper (count →7, reply `T6-B-OK`), then a seeded
  `unknown` entry was written for its key, simulating the lost
  response. Repeating the send under that key returned the recorded
  `unknown` and **did not resend** — count stayed 7. State check
  proved the original delivery, and a corrective ledger entry marked
  the key `verified` without any resend (same pattern as T3's
  corrective entry; history preserved, nothing rewritten).

**Net T6 verdict:** every failure mode ends in a clean, legible error
or a recorded ledger state; the idempotency discipline holds under
both drop points; no duplicate turn was created in any drill.

## T7 — Cost check (from the test thread's rollout, per-turn deltas of
cumulative `total_token_usage`; 86% of all input was cached)

| Turn | Input | of which cached | Output | Total |
|---|---|---|---|---|
| T3 create (`BRIDGE-CREATE-OK`) | 22,389 | 12,928 | 10 | 22,399 |
| T3 send (`BRIDGE-SEND-OK`) | 22,601 | 22,272 | 10 | 22,611 |
| T5 steered turn (haikus) | 70,128 | 57,344 | 472 | 70,600 |
| T5 interrupted turn | 0 recorded | — | 0 recorded | 0 recorded |
| D1 incident turn ("The message arrived.") | 48,199 | 35,072 | 8 | 48,207 |
| T6-A send (`T6-A-OK`) | 48,298 | 48,000 | 9 | 48,307 |
| T6-B send (`T6-B-OK`) | 48,513 | 48,128 | 9 | 48,522 |
| **Thread cumulative** | **260,128** | **223,744** | **518** | **260,646** |

- **Read/status/rollout tools consume zero model tokens** — confirmed
  structurally: token records exist only inside turns, and the thread's
  turn count moved only on sends across dozens of read calls in
  M2–T6.
- A trivial send costs ~22.5K input on a fresh thread and ~48.4K once
  the thread carries several turns of history — thread history, not the
  message, dominates. Steering a turn costs the turn's own full context
  (70.6K here).
- The interrupted turn recorded no token usage at all (no
  `token_count` event was written before the interrupt landed) —
  reported as *recorded* zero; the rollout cannot prove what the
  service metered.
