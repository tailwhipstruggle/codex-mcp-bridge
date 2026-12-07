# First-run smoke checklist

Run these in order on a fresh setup. Every step uses disposable
test threads; nothing touches the user's real conversations.
Expected results are the *shape* of success — exact ids and timings
vary.

1. **Pipe discovery + list (Route A, read-only)**
   `bridge-cli.mjs list` → returns the user's thread list with ids,
   titles, statuses. Proves the app-tools pipe was found and the
   SSH route works. Costs no model tokens.

2. **Read + rollout (Routes A and C)**
   `bridge-cli.mjs read <any thread id>` and
   `bridge-cli.mjs rollout <same id>` → both return content; the
   rollout summary's turn-context count is ≥ the pipe's turn count
   minus at most the in-flight turn.

3. **Create a test thread (Route A)**
   `bridge-cli.mjs create-test` → a thread titled
   `[MCP-BRIDGE TEST] …` appears, is registered in
   `test-threads.json` on the host, and answers its prompt.

4. **Idempotent send (Route A)**
   `bridge-cli.mjs send <test id> smoke-key-0001 "Reply with exactly: SMOKE-OK"`
   → `state: "verified"`, and the rollout gains exactly one turn.
   Run the *same command again* → `duplicate: true`, and the
   rollout gains **no** new turn.

5. **Shared server round trip (Route B)**
   Start the shared server (SETUP.md §4).
   `bridge-cli.mjs create-shared` → a thread id.
   `bridge-cli.mjs send-wait <id> smoke-key-0002 "Reply with exactly: SMOKE-B"`
   → `ack: "event"`, `status: "completed"`, `reply: "SMOKE-B"`.
   Stop the server.

6. **Handover round trip**
   With the shared server running:
   `bridge-cli.mjs checkout-shared <test id>` →
   `bridge-cli.mjs checkin-shared <test id>` → both succeed;
   `bridge-cli.mjs status <test id>` shows the thread not loaded.
   Then `bridge-cli.mjs checkin-desktop <test id>` → released via
   the pipe. The thread's content is unchanged throughout.

7. **Operator-token gate (negative test)**
   Temporarily rename the agent host's
   `hidden_files/operator-token.txt`, then
   `bridge-cli.mjs send <a real thread id> smoke-key-0003 "x" --real`
   → the helper **refuses** (not a registered test thread) and
   nothing is dispatched. Restore the token file. Repeat with the
   token in place on a *test* thread if you want the positive path
   without touching a real thread.

8. **Mailbox round trip**
   On the Windows host:
   `node %USERPROFILE%\codex-mcp-bridge\mailbox-drop.mjs --from smoke "hello"`
   → prints an entry id.
   `bridge-cli.mjs mailbox-status` → `count` increased by 1.
   `bridge-cli.mjs mailbox-ack <entry id>` → ack appended; a second
   `mailbox-read` shows the ack entry naming the id.

If a step fails, the RUNBOOK's failure-signature table is the next
stop; the DESIGN doc explains which route owns which operation.
