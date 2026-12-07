# Donor Notes — Codex Anywhere Fork (T0)

Read 2026-12-07 from the on-disk checkout on the Windows host (branch `mobile`):
`src/connector/desktop-native-pipe.ts`, `native-frame-reader.ts`,
`codex-desktop.ts`. Study copies in `hidden_files/donor-study/` (reference
only — not project source). Shared-app-server wiring
(`shared-app-server-controls.ts` + callers) is **not** yet read; that is
the Route B spike, still to do before any endpoint work.

## App-tools pipe protocol (exact)

- Discovery: `readdir('\\\\.\\pipe\\')`, prefixes tried in order
  `codex-app-tools-`, then `codex-browser-use-`; probe each candidate in
  parallel, keep the first that qualifies, close the rest.
- Framing: 4-byte little-endian length prefix + UTF-8 JSON body;
  `MAX_FRAME_BYTES = 8 MiB` (payload, header excluded); reader rejects a
  zero/oversized length before allocating.
- Probe: JSON-RPC request `tools/list` with params
  `{threadStartKind: 'all'}` (5 s cap during discovery). Accept only if
  the result's tools include `send_message_to_thread` with
  `namespace === 'codex_app'`; tool definitions retained by name.
- Call: JSON-RPC `tools/call` with params `{arguments, callerSource:
  'codex', callId, namespace: 'codex_app', threadId: callerThreadId,
  tool, turnId: callId}`. Result payload is recovered from
  `structuredContent` / `data` / `output`, else by JSON-parsing
  `contentItems[].json` / `.text` (live probe tonight: payload arrived
  under `contentItems`, result keys were `contentItems, success`).
- Timeout semantics (fork): a request timeout does **not** close the
  shared socket and does not cancel host execution — expiry is reported
  with `dispatched: true`. Bridge must treat timed-out mutations as
  *unknown outcome*, never as failed-and-safe-to-retry.
- Identity guard: task-scoped tools (`send_message_to_thread`,
  `set_thread_title`, `read_thread`, `set_thread_archived`) and any call
  carrying a `threadId` argument require
  `arguments.threadId === callerThreadId`, else
  `desktop_thread_identity_mismatch` before the pipe is even opened.
  Rationale: a bridge request is never an inter-task delegation borrowing
  another identity. **Design consequence:** Route A `read_thread` /
  `send_message_to_thread` for an arbitrary target thread means the
  bridge presents that thread as its own caller — acceptable for the user's
  own agent acting on his instruction, but it must be a conscious,
  logged choice in our implementation, not an accident of copying.
- `list_threads` call (fork): arguments `{mode: 'history', source:
  'codex', hostId: 'local', limit: ≤50}`; caller thread ID required by
  the fork's wrapper (returns `[]` without one) though the tool's own
  schema marks every prop optional. Rows filtered to `kind === 'codex'`,
  `hostId` local/absent; pinned and regular lists merged.
- `read_thread` state read (fork): arguments `{threadId, turnLimit: 1,
  includeOutputs: false, maxOutputCharsPerItem: 1000}`, plus
  `includeTurns: false` injected when the live schema exposes a boolean
  `includeTurns` (metadata-only mode). Status read from
  `payload.thread.status` (`type` + `activeFlags`, e.g.
  `waitingOnApproval`).
- Writer-lock check (fork): `$CODEX_HOME/thread-writer-locks/<threadId>.lock`
  existence, gated on a `.coordination.lock` registry file being present
  (older versions may lack the registry → check skipped).
- `supportsAppToolsInput`: `send_message_to_thread` schema must be an
  object with string `threadId` + `prompt`, required exactly
  `[threadId, prompt]`, optional `hostId/model/thinking` strings if
  present. **Verified against the live Desktop 2026-12-07 — matches.**

## Shared app-server controls (read 2026-12-07, Milestone 5 spike)

From `shared-app-server-controls.ts` + `config.ts` in the same checkout:

- The fork **never starts the server**. It is a client only. Configuration
  is by environment variables: `CODEX_SHARED_APP_SERVER_URL` (must be
  loopback `127.0.0.1`/`[::1]` — enforced in `loadConnectorConfig`),
  `CODEX_SHARED_APP_SERVER_TOKEN_FILE` (absolute path, required),
  `CODEX_SHARED_APP_SERVER_THREAD_ID` (the single managed thread).
- Client auth: token read from the file, trimmed, must match
  `^[A-Za-z0-9._~-]{32,4096}$`; sent as `Authorization: Bearer <token>`
  on the WebSocket handshake. Then JSON-RPC `initialize`
  (`clientInfo: codex-anywhere-shared-controls`, capabilities
  `experimentalApi: true, requiredHumanApproval: true`) + `initialized`.
- Server side (from `codex app-server --help` on the Windows host, 0.172.0):
  `codex app-server --listen ws://IP:PORT --ws-auth capability-token
  --ws-token-file <absolute path>` — the same token file serves both
  sides. (`signed-bearer-token` mode also exists; capability-token is
  the fork's mode.)
- Watch flow: `thread/loaded/list` → if the managed thread is not
  loaded, `thread/read` sanity check → `thread/resume
  {excludeTurns: true}` to subscribe. Errors matching /already has an
  active writer/i map to a distinct `shared_app_server_existing_writer`.
- Steer path (`sendMessage`): managed thread only. If
  `thread.status.type === 'active'`: fetch live turn via
  `thread/turns/list {limit:1, sortDirection:'desc',
  itemsView:'notLoaded'}` (first entry with `status === 'inProgress'`);
  refuse `turn_id_mismatch` if a supplied `expectedTurnId` differs; then
  `turn/steer {threadId, expectedTurnId, input:[{type:'text', text,
  text_elements:[]}]}`. If `idle` and no expectedTurnId: `turn/start`.
  Anything else: `turn_not_active`.
- Stop path: `turn/interrupt {threadId, turnId: expectedTurnId}` after
  the same live-turn equality check.
- Approvals: server requests `item/commandExecution/requestApproval`,
  `item/fileChange/requestApproval`, `item/permissions/requestApproval`
  are captured with a sha256-derived approval ID; answering sends
  `{decision: accept|decline|cancel}` (or a permissions object) as the
  response to the original request ID, confirmed by watching for
  `serverRequest/resolved`. (Bridge v1 posture stays surface-only.)
- Compaction: `thread/compact/start` on an idle watched thread, driven
  to completion by `item/completed` (contextCompaction) +
  `turn/completed` events, 180 s budget.
- Managed-thread keeper: `startManaging()` re-watches the managed
  thread every 8 s, retrying silently — the comment says "after the
  prior writer releases", i.e. the fork expects writer contention with
  Desktop to be a normal, transient state.
