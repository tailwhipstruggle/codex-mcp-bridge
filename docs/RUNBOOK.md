# Codex MCP Bridge — Runbook

Operating notes for the bridge as built and verified 2026-12-07
(milestones 1–5, T6 drills, T7 costs). Source of truth for procedures;
evidence lives in the `docs/REPORT-*.md` files.

## Components

- **MCP server** (Muse's VM): `src/server/mcp-server.mjs`, stdio,
  dependency-free. Not yet registered in Muse's MCP config — run
  manually or via `tests/mcp-client.mjs`.
- **Helper** (the Windows host): `src/helper/bridge-helper.mjs`, deployed to
  `%USERPROFILE%\codex-mcp-bridge\bridge-helper.mjs`. One op per call,
  args as JSON on stdin, one JSON object out.
- **Transport to the Windows host:** `scripts/host-ssh.sh` / `host-scp.sh`
  (runtime proxy, port 3130 via socat; credentials from the
  environment, never printed or stored).
- **Ledger:** `hidden_files/bridge-ledger.jsonl` (VM side, append-only).

## Routes

- **A — app-tools pipe** (Desktop thread ops): discovery enumerates
  `\\.\pipe\codex-app-tools-*`, probes `tools/list`, accepts only a
  host exposing `codex_app.send_message_to_thread`. Pipe names change
  on every Desktop restart; never hard-code one.
- **B — shared app-server** (steer/interrupt/start on shared-server
  turns): on-demand only, see below.
- **C — rollout tail** (`%USERPROFILE%\.codex\sessions\...\*.jsonl`):
  read-only; works with Desktop closed; the verifier of record.
  Turn count = `turn_context` records (length, not mtime, is the
  growth signal).

## Shared app-server lifecycle (on-demand; nothing persistent)

Start (from the VM, over SSH):

```
powershell -NoProfile -ExecutionPolicy Bypass -File %USERPROFILE%\codex-mcp-bridge\start-shared-server.ps1
netstat -ano -p TCP | findstr "39177"   :: expect LISTENING
```

This WMI-creates `run-shared-server.cmd`, which runs stock
`codex app-server --listen ws://127.0.0.1:39177 --ws-auth
capability-token --ws-token-file %USERPROFILE%\codex-mcp-bridge\ws-token.txt`.
Logs: `app-server.log` / `app-server.err.log` in the same directory.

Stop: `taskkill /F /T /PID <wmi-created pid>` (the PID printed by the
start script), then re-check netstat — only TIME_WAIT remnants should
remain.

Do **not** start it with a Node detached spawn or plain SSH background:
children of the SSH session die when it closes (learned in the probe
milestone). WMI `Win32_Process.Create` is the working pattern; `wmic`
no longer exists on this Windows build.

Token: `%USERPROFILE%\codex-mcp-bridge\ws-token.txt`, 64 hex chars,
ACL'd to the user's user only. The value is never printed, logged, or
copied off the Windows host; the helper reads it in-process. Regenerate with
`scripts/gen-token.mjs` on the Windows host if rotation is ever wanted (then
restart the server).

## Route B tool surface (MCP)

Five tools wrap the shared server (all require it running; all fail
cleanly with `ECONNREFUSED` when it is not):

- `codex_create_shared_thread` — creates a thread **on** the shared
  server (`thread/start`). This is the reliable Route B workflow:
  server-born threads have no Desktop-backend writer.
- `codex_shared_status` — loaded? thread status, active/newest turn.
- `codex_start_turn` — start a turn (consumes usage).
- `codex_steer_turn` — mid-turn steer; `expectedTurnId` must equal the
  live turn id or the server refuses (verbatim mismatch error).
- `codex_interrupt_turn` — interrupt a running turn.

**The writer rule (learned in the MCP-wrap acceptance, 2026-12-07):**
`thread/resume` of a *Desktop-born* thread fails with `already has an
active writer` while Desktop's backend holds that thread — which is
the case from creation, and after any pipe `read_thread` (the read
loads it). T5's resume succeeded only because the Windows host had rebooted and
the thread was cold. No release was observed within ~6 minutes of
watching. So: threads you intend to steer should be **born on the
shared server**; Desktop-born threads are Route A (pipe) citizens —
send via `codex_send_message`, read via pipe/rollout. A server-born
thread is not materialized until its first turn: status calls before
that fail legibly with "not materialized yet".

## Guardrails (enforced in the helper, on the Windows host)

- `create_thread`: projectless only, title must start with
  `[MCP-BRIDGE TEST`.
- `send_message` / `shared_t5`: only thread IDs registered in
  `%USERPROFILE%\codex-mcp-bridge\test-threads.json`.
- Sends from the MCP server additionally require an idempotency key
  (≥8 chars), reserved in the ledger **before** dispatch.
- Real-thread operations (`allowReal`, CLI `--real`) additionally
  require the **operator token**: the helper verifies
  `args.operatorToken` against `%USERPROFILE%\codex-mcp-bridge\operator-token.txt`
  (ACL-restricted). The server forwards the token only from its own
  environment (`BRIDGE_OPERATOR_TOKEN`, set by the CLI from
  `hidden_files/operator-token.txt`); a token supplied as a tool
  argument is always discarded. No token in the chain → the helper
  refuses, which is the safe direction.

## Idempotency discipline

- The ledger's check-and-reserve is **atomic across processes**
  (exclusive lock file in `src/server/ledger.mjs`): two bridge
  invocations racing one key produce exactly one dispatch; the
  loser gets the recorded outcome. Unit + cross-process race tests
  live in `tests/ledger.test.mjs` (`node --test tests/ledger.test.mjs`).
- Same key + same message → recorded outcome returned, **never**
  resent, whatever state the key is in.
- Key in `reserved`/`unknown` (e.g. SSH dropped mid-send): do **not**
  blind-retry. Resolve by state check first — rollout turn count and
  the newest turn's status/content via `codex_read_thread` /
  `codex_read_rollout`:
  - Delivery absent → send under a **new** key.
  - Delivery present → append a corrective ledger entry marking the
    key `verified`; never resend.
- `dispatched` with `afterTurns = baseline + 1` means delivered even if
  the verification read raced the turn's completion (seen in T6-A);
  confirm content on the next read.

## Delivery acks (Route B send-and-wait)

`codex_send_and_wait` (CLI: `send-wait`) starts a turn on the shared
server and waits on a core `AppServerSession`: the ack is the
`turn/completed` event correlated by turn ID. Ack values: `event`
(observed), `state-check` (the inactivity watchdog fired; outcome
read back via `thread/read`), `timeout` (no completion inside the
budget; the turn may still finish). Under the same ledger discipline
as `codex_send_message`.

## Failure signatures (all verified in T6)

| Symptom | Meaning | Action |
|---|---|---|
| `desktop_tool_unavailable:<tool>` | Desktop closed or pipe gone | Route C reads still work; retry pipe ops when Desktop is back |
| `connect ECONNREFUSED 127.0.0.1:39177` | Shared server not running | Start it (above) if steering is intended |
| `ws upgrade refused: HTTP/1.1 401 Unauthorized` | Token mismatch | Check token file exists; regenerate only with the user's word |
| Steer error `expected active turn id X but found Y` | Stale turn ID | Re-read the live turn (`thread/turns/list`) and steer with the fresh ID |
| `shared_app_server_existing_writer` (fork's term) | Desktop backend is running a turn in that thread | Wait for it to finish; steering applies to shared-server turns |

## Costs (T7, the Windows host's loaded config)

- Read/list/status/rollout calls: **0 model tokens**, ~1–4 s each.
- A send turn: ~22.5K input on a fresh thread, ~48K on a thread with
  several turns of history (86% cached). History dominates — prefer
  fresh threads for one-shot delegations.
- Steering costs the turn's full context again; batch steers.

## Test hooks (drills only)

- `BRIDGE_PIPE_NAME` env (helper): pin pipe discovery to one name —
  used with a dead name to simulate Desktop loss.
- `BRIDGE_TOKEN_FILE` env (helper): alternate token file path — used
  with a wrong token to prove 401 handling.
- Verify any helper change is actually deployed before relying on it:
  `findstr /C:<marker> codex-mcp-bridge\bridge-helper.mjs` on the Windows host.
  (An edit once "applied" to a nonexistent function name and a drill
  ran against live code — see REPORT-T6T7 disclosure.)

## Publication gate (standing, adopted 2026-12-07)

No push to a public remote — normal or force — without a full
publication audit of the exact history being pushed, run first:

1. **Secrets:** `gitleaks detect` over the full history (all refs).
   Zero findings required.
2. **PII / infrastructure dictionary scan** over every revision
   (`git grep` across all revs): the operator's name in prose, OS
   username paths (`C:\Users\<name>`, `/home/<name>`), hostnames,
   tailnet names/IPs, LAN and egress IPs, thread UUIDs, employer and
   project codenames. Zero non-allowlisted findings required.
3. **Allowlist (by the operator's standing decision):** the name in
   LICENSE copyright lines and in package `author` fields (legal
   attribution), the public GitHub handle where it is the repos' own
   remote URL, and noreply commit identities. Known false positives:
   the RFC 6455 WebSocket GUID and null-UUID test fixtures.
4. **Verify from a fresh clone** of the pushed remote afterward, not
   just the working repo — the clone is what the world gets.

Why this exists: the first purge was scoped to secrets and missed
username paths in five files; a later feature commit then added fresh
name references and was pushed unaudited. Both were caught by an
external audit, not by the pusher. The gate is the fix; a rewrite is
only ever the cleanup. If the scan finds anything, scrub (forward fix
at HEAD plus a history rewrite when the standard requires it) and
re-run the whole gate before pushing.
