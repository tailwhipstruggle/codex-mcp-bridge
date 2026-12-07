# Milestone 4 — send_message + Idempotency (T3)

**Date:** 2026-12-07 · **Result: PASS** (with one verification-logic fix
found and applied during the test — detailed below)
**Test thread:** `<thread-id>`,
"[MCP-BRIDGE TEST 2026-12-07] send +…" — created by the bridge itself,
projectless, still present in Desktop for the user's inspection.

## What was added

- **Helper ops** (`bridge-helper.mjs`, redeployed to the Windows host):
  `tools_schema` (full input schemas from the live pipe), `create_thread`,
  `send_message`, `wait_threads`.
  - **Guardrail enforced in the helper itself**, not just the server:
    `create_thread` only creates *projectless* threads whose title starts
    with `[MCP-BRIDGE TEST`; `send_message` only sends to thread IDs
    recorded in `%USERPROFILE%\codex-mcp-bridge\test-threads.json` at
    creation time. Verified live: a send attempt to the user's T-C thread was
    refused — `send_message refused: thread is not a registered bridge
    test thread`.
  - Schemas fetched first (T0-style): `create_thread.target` accepts
    `{type:'projectless'}` — no project checkout is touched by test
    threads. `wait_threads` takes up to 8 targets, `timeoutMs` ≤ 120000.
- **MCP tools:** `codex_create_test_thread`, `codex_send_message`.
- **Idempotency ledger:** `hidden_files/bridge-ledger.jsonl` (append-only,
  on Muse's VM). `codex_send_message` requires an `idempotencyKey`,
  hashes `threadId + message`, and **reserves the key before dispatch**.
  A repeat key returns the recorded outcome and never re-dispatches; a
  key reused with a different payload is flagged as a conflict.

## T3 run, step by step

1. **Create:** `codex_create_test_thread` → success, thread
   `<thread-id>`, projectless output dir under
   `Documents\Codex\2026-12-07\this-is-a-disposable-bridge-test\`.
   First turn completed; agent replied exactly `BRIDGE-CREATE-OK`;
   thread idle.
2. **Send:** `codex_send_message` (key `t3-send-2026-12-07-001`, message
   "…Reply with exactly: BRIDGE-SEND-OK") → dispatched. Turn 2 completed
   with agent reply exactly `BRIDGE-SEND-OK`, confirmed independently by
   pipe `read_thread` **and** rollout (2 turn_contexts, lastAssistant =
   `BRIDGE-SEND-OK`).
3. **Duplicate-key resend:** the identical MCP call was repeated → the
   server returned `duplicate: true` with the recorded verified outcome
   and did **not** resend. Rollout turn count afterward: still **2**.
   No duplicate turn exists.
4. **Guardrail probe:** send to a non-registered thread → refused by the
   helper before dispatch (see above).

## The one defect found — and fixed

The server's first verification pass searched the pipe's `read_thread`
output for the sent message's text and reported `verified: false`.
**The send had actually succeeded.** Cause: for these projectless
threads, `read_thread` items expose `agentMessage` text but not the user
message text (both test turns show only `functionCallOutput` +
`agentMessage`). Verification-by-message-text is therefore unreliable on
this route.

Fix, applied to `mcp-server.mjs` and recorded as a corrective entry in
the ledger itself (the ledger's append-only history shows
reserved → dispatched → dispatched → verified, nothing rewritten):
verification now uses (a) rollout `turn_context` count increasing by
exactly 1 over a pre-dispatch baseline, and (b) the pipe showing the
newest turn `completed`. Both signals agreed for the T3 send.

**Send semantics, now observed:** `send_message_to_thread` on an idle
thread starts a new turn immediately (it does not sit queued) and the
turn runs to completion in Desktop. This is stronger than the design's
conservative "turn-boundary delivery" assumption for the idle case. What
it does on a *running* thread is still untested — that behaviour belongs
to the T5/Route B work, and the design's steer path is unchanged.

## Cost note

Two model turns total (create + send), both with one-line prompts and
one-line replies, on the Windows host's loaded config. Exact token counts are not
exposed by the pipe responses; T7 (cost check) remains open for a fuller
accounting via `get_usage_limits` / rollout token events if needed.

## Left for the user

- The test thread is still in Desktop, titled
  "[MCP-BRIDGE TEST 2026-12-07] send +…". Confirming it's visible there
  closes the T3 acceptance item that needs human eyes. It can be archived
  or deleted afterwards — the pipe exposes both tools, but per the
  project rules I won't delete it without your word.
- The send guardrail currently limits `codex_send_message` to bridge
  test threads. Widening it to real threads is a deliberate decision for
  later (it was the design's allowlist posture for v1).

## Next

Milestone 5: Route B spike — read `shared-app-server-controls.ts` and
its wiring in the on-disk fork, extract how the shared endpoint is
started, where its token lives, and what "shared" attaches to. Report
back with the exact stand-up commands **before** anything is started;
the endpoint lifecycle go-ahead remains a separate gate.
