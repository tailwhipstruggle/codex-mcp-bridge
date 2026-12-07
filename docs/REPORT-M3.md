# Milestone 3 — MCP Skeleton + Route A Read Tools (T2)

**Date:** 2026-12-07 · **Result: PASS** (all components, end-to-end)
**Scope honored:** read-only tools only. No message sent, no thread
modified, no model tokens consumed on the Codex side.

## What was built

| Piece | Location | Notes |
|---|---|---|
| MCP server | `src/server/mcp-server.mjs` (Muse VM) | Dependency-free MCP over stdio (NDJSON JSON-RPC): `initialize`, `ping`, `tools/list`, `tools/call`. No listener, no stored credentials. Per call it spawns `scripts/the Windows host-ssh.sh` once and feeds the helper its args as JSON on stdin. |
| The Windows host helper | `src/helper/bridge-helper.mjs`, deployed to `%USERPROFILE%\codex-mcp-bridge\bridge-helper.mjs` on the Windows host | One op per invocation, one JSON object out. Ops: `list_threads`, `read_thread`, `rollout_read`, `thread_status`. Pipe client + discovery adapted from the fork per `docs/donor-notes.md`. |
| MCP tools exposed | — | `codex_list_threads`, `codex_read_thread`, `codex_read_rollout`, `codex_get_thread_status` |

Design choices carried out as approved: the Route B token does not exist
yet and nothing on the VM talks to a pipe directly; `read_thread` presents
the target thread as its own caller (`callerMode: 'self'`, returned in the
result and noted in the helper source) per the fork's identity guard.

## Tests

1. **Helper direct (SSH):** `list_threads {limit:5}` → same 5 threads, same
   order as the Milestone 2 probe, same pipe
   (`codex-app-tools-f016c99a-…`, Desktop not restarted since M2).
2. **MCP end-to-end (stdio):** a scripted MCP client drove
   `initialize` → `tools/list` (4 tools) → `codex_list_threads {limit:3}`
   → `codex_get_thread_status`. All responses well-formed, `isError`
   false. Transcript: `hidden_files/m3-mcp-transcript-2026-12-07.jsonl`.
3. **T2 — pipe vs rollout agreement**, on thread
   `<thread-id>` ("Respond to greeting", the T-C
   test thread). Evidence: `hidden_files/m3-t2-pipe-read.json`,
   `hidden_files/m3-t2-rollout-read.json`.

   | Check | Pipe (Route A) | Rollout (Route C) | Agree? |
   |---|---|---|---|
   | Thread ID | `<thread-id>` | session_meta.id `<thread-id>` | ✔ |
   | cwd | `…\Documents\Codex\2026-12-07\hel` | session_meta.cwd identical; originator `Codex Desktop` | ✔ |
   | Turns | 2 turns, both `completed` | 2 `turn_context` records | ✔ |
   | Assistant messages | 2 `agentMessage` items | 2 assistant-role messages | ✔ |
   | Last assistant text | "**T-C status for the assistant** …" | identical, byte-for-byte over the compared 400 chars | ✔ |
   | Status / activity | `idle`, no activeFlags | last entry 2026-12-07T08:22:38Z (= T-C completion) | ✔ |
   | Rollout size | — | 173,871 bytes — exactly the post-growth size recorded by the T-C verification on 2026-12-07 | ✔ |

   **One explained difference:** rollout counts 3 user-role messages vs
   the pipe's 2 user turns. The extra rollout "user" message is the
   injected AGENTS.md instructions context, and the rollout also carries
   6 developer-role messages the pipe view does not surface. Substantive
   turns agree 2/2; the difference is rollout-schema bookkeeping, not
   divergence. Rule for the bridge: use pipe reads for conversation
   content, rollout reads for existence/size/timing — never mix counts
   across routes without this correction.

## Known limits of this milestone

- The MCP server is not yet registered in any Muse MCP configuration —
  it is exercised via a scripted stdio client. Wiring it into Muse's own
  tool surface is a separate step (and a config change to discuss).
- Helper discovery is sequential per call (~1–4 s per tools/call observed,
  dominated by SSH + probe). Fine for v1; a keep-alive connection is a
  later optimization, deliberately not built now.
- `DEFAULT_CALLER` for `list_threads` is the disposable T-A test thread
  ID, hardcoded with a comment and overridable per call.
- Error from the pipe when Desktop is closed has not been drill-tested
  yet — that is T6 (failure drills), still ahead.

## Next

Milestone 4 (design §11 step 4 / test T3): `codex_send_message` with the
idempotency ledger, tested against a disposable thread — trying the
pipe's own `create_thread` first to make the test thread, falling back
to the user creating it in Desktop. Then the Route B spike (read
`shared-app-server-controls.ts` wiring) and the endpoint gate.
