# Codex MCP Bridge — Design

**Status:** DRAFT for the user's review — 2026-12-07
**Project owner:** Muse (the assistant), in the "Codex MCP Bridge" side chat
**Gate:** No bridge code is written until the user reviews this design in that chat.
No persistent service, scheduled task, or startup item is installed by this
project without the user's explicit go-ahead in that chat, per step.

## 1. Goal

Give Muse a structured, agent-callable (MCP) interface to the user's Codex
environments — primarily Codex Desktop threads on **the Windows host** (Windows PC) —
that goes beyond the verified `codex queue` capability (message lands at a
turn boundary only):

- List and read Desktop threads directly (no model call, no queue round-trip)
- Send a message to a specific thread, with verified delivery
- Steer (`turn/steer`) or interrupt (`turn/interrupt`) a turn already running,
  where the architecture genuinely supports it
- Report live thread/turn status cheaply and deterministically

Non-goals for v1: the fork's relay, web/mobile client, and video; the fork's
own stdio app-server for self-owned threads (Muse already has verified
`codex exec` / `resume` / `queue` recipes in the codex-coordination skill);
any public or LAN exposure; any change to Codex versions or auth.

## 2. Established facts this design builds on (verified 2026-12-07)

Sources: `~/workspace/optimizations/codex-coordination-investigations-5-8-2026-12-07.md`,
`~/workspace/optimizations/codex-coordination-verification-report-2026-12-07.md`,
`~/workspace/custom-skills/codex-coordination/SKILL.md`. Not re-verified here.

1. **App Server protocol is complete** in both installed versions (the Linux host
   Codex 0.163.0; the Windows host 0.172.0): `thread/list`, `thread/loaded/list`,
   `thread/read`, `thread/resume`, `turn/start`, `turn/steer`,
   `turn/interrupt` all exist in the generated schemas.
2. **The Desktop backend cannot be dialed directly.** It is a `codex.exe`
   child of `ChatGPT.exe` serving its parent over inherited stdio, with no
   `--listen` flag and no app-server control pipe (338 pipes enumerated).
   The legacy `\\.\pipe\codex-ipc` owner/follower pipe is **absent** on the
   current Desktop build (dormant route; do not design on it).
3. **Two viable control routes remain** (both demonstrated by the user's Codex
   Anywhere fork, on-disk checkout on the Windows host, branch `mobile` — the checkout,
   not GitHub, is the source of truth):
   - **Route A — app-tools pipe** (Desktop-hosted tool pipes), and
   - **Route B — a shared app-server endpoint** that the steering client
     talks to over WebSocket + Bearer token. No such endpoint exists on
     the Windows host today; the user has approved standing one up as part of this
     project, subject to the lifecycle gate in §7.
4. **Rollouts are a serverless fallback.** `~/.codex/sessions/**/rollout-*.jsonl`
   supports status/history with byte-offset cursors; on the Windows host, file **length**
   (not mtime) is the reliable activity signal. Older the Windows host sessions are
   `.jsonl.zst`.
5. **Hosts/access:** the Windows host = `small@<tailscale-ip>:22` (Windows 11, Codex
   0.172.0, Desktop package OpenAI.Codex 26.1201.5006.0, shared
   `%USERPROFILE%\.codex`, Node v24.15 present); the Linux host =
   `<user>@<tailscale-ip>:2222` (Debian 13, Codex 0.163.0, no Node installed).
   SSH goes through the runtime proxy with the socat ProxyCommand port
   changed to **3130**. First connection per address was approved 2026-12-07.
6. **Auth is ChatGPT subscription only on both hosts.** No API-key path
   exists or may be created. Subscription quota is assumed to be one shared
   pool across hosts; the Windows host delegations cost materially more input tokens
   than the Linux host's (measured 360K vs 80K on the same write task) because of
   the Windows host's loaded config — so bridge operations that burn model turns must
   be deliberate, and read/status operations must burn none.

## 3. Architecture — what runs where

```
┌─ Muse's VM ─────────────────────────────┐      ┌─ the Windows host (Windows, user `small`) ──────────────┐
│                                          │      │                                               │
│  Muse main agent                       │      │  Codex Desktop (ChatGPT.exe → codex.exe)      │
│      │ MCP (stdio, local only)           │      │      ├─ \\.\pipe\codex-app-tools-<uuid>  ─────┼─ Route A
│      ▼                                   │ SSH  │      └─ shared %USERPROFILE%\.codex sessions  │
│  codex-mcp-bridge server (this project)  │─────▶│  bridge-helper (invoked per call, not a       │
│      - tool definitions + validation     │ 3130 │   service): pipe client / WS client /         │
│      - idempotency ledger, request IDs   │      │   rollout reader — runs locally on the Windows host,    │
│      - route selection, result shaping   │      │   returns JSON on stdout over the SSH session │
│                                          │      │                                               │
│                                          │      │  shared app-server (Route B, §7 — gated)      │
│                                          │      │   ws://127.0.0.1:<port>, Bearer token file ───┼─ Route B
└──────────────────────────────────────────┘      └───────────────────────────────────────────────┘
        the Linux host: out of scope for v1 except as a future second target
        (same MCP tools, host parameter; no Desktop there, so Route B /
        exec-resume semantics only — decided when/if the user wants it)
```

**Key structural decision — a per-call helper on the Windows host, not a daemon.**
The MCP server on Muse's VM does not speak Windows named pipes or hold the
Route B token itself. For each tool call it opens (or reuses) the verified
SSH connection and runs a small Windows-native helper (`bridge-helper`,
TypeScript/Node — the Windows host already has Node 24, and the donor code is TS)
that performs exactly one operation locally on the Windows host and prints one JSON
result to stdout. Consequences:

- **Nothing persistent is needed for Routes A and C.** The helper exists
  only for the duration of a call. This keeps Milestones 1–3 inside the
  current approval with zero installed services.
- **The Route B token never leaves the Windows host** (see §6). The helper reads it
  locally and talks to the loopback WebSocket itself.
- Failure surface is small and debuggable: each call is one SSH exec with a
  captured exit code and a structured result — the same evidence pattern as
  the verified delegation recipes.

**Language:** TypeScript/Node end-to-end, to reuse donor logic (pipe
discovery/probe, framing, shared-controls guards, rollout cursors) with
minimal translation. Donor code is copied selectively with provenance noted
per file — the fork is prior art / donor, not the deliverable deployed as-is.

## 4. The control routes and which operations each carries

### Route A — app-tools pipe (Desktop-owned threads; primary for thread ops)

Donor: fork `src/connector/codex-desktop.ts` + `desktop-native-pipe.ts`.

- Enumerate `\\.\pipe\`, filter `codex-app-tools-*` (ignore
  `codex-browser-use-*`, `codex-computer-use-*`, `codex-mcp-*` for v1).
- Probe each candidate with JSON-RPC `tools/list`; accept **only** a host
  exposing `send_message_to_thread` in namespace `codex_app`. Fail closed
  if no candidate qualifies.
- Framing: 4-byte little-endian length-prefixed JSON-RPC, 8 MiB cap.
  Calls are MCP-shaped `tools/call` with `namespace: 'codex_app'`,
  `callerSource: 'codex'`.
- Carries: `list_threads`, `read_thread`, `list_projects`,
  `send_message_to_thread`, `set_thread_title`, `set_thread_archived`.
  (`navigate_to_codex_page` exists but is **excluded** from v1 — it is a GUI
  side effect Muse does not need.)
- **Honest limit:** Route A is not proven to steer or interrupt a running
  turn. `send_message_to_thread` is treated as "deliver a message to the
  thread" (new/queued turn semantics, like `codex queue`, until a test on a
  disposable thread proves otherwise). Steering lives on Route B.

### Route B — shared app-server (steering; official protocol over WS)

Donor: fork `src/connector/shared-app-server-controls.ts`.

- WebSocket + Bearer token (token read from a file on the Windows host by the helper).
- Carries: `thread/loaded/list`, `thread/read`, `thread/resume`,
  `thread/turns/list`, `turn/start` (thread idle), **`turn/steer` (thread
  active)**, `turn/interrupt`, `thread/compact/start`.
- **Steering guard (copied from the fork, non-negotiable):** before any
  `turn/steer`, fetch the thread's live state and require the caller's
  `expectedTurnId` to equal the server's current turn ID; refuse on
  mismatch. Never steer "whatever turn happens to be running."
- **Approvals:** server-initiated approval requests are **surfaced** to
  Muse (and through Muse, to the user) — v1 does not auto-accept, auto-decline,
  or answer approvals at all. Answering approvals is a separate, later
  decision for the user.
- **Managed-thread gating (v1):** following the fork, send/steer/interrupt
  on Route B are restricted to an allowlist of thread IDs in the bridge
  config — initially exactly the disposable test thread(s), then threads
  the user explicitly adds. Route A reads are not allowlist-gated; Route A
  sends follow the same allowlist until the user widens it.
- **Open spike before Route B can be built:** how the fork's "shared"
  server is actually stood up and attached (who starts it, what config
  points Desktop / threads at it, what the token file path and format are)
  must be read out of the on-disk checkout (`shared-app-server-controls.ts`
  and its callers/config) as the first Route B task. This design does not
  guess at it. §7 proposes the lifecycle once that wiring is known.

### Route C — rollout tail (serverless read-only fallback)

Donor: fork `src/connector/rollout-tail.ts` (byte-offset cursors,
`rollout:v1:<offset>`, chunked scans, partial-row recovery).

- Carries: thread status and history reads when Desktop is not running
  (Route A unavailable) or a pipe read fails; incremental catch-up after a
  disconnect; post-send verification (rollout length growth + parsed
  `response_item` payloads) without any model call.
- Read-only, always. Handles plain `.jsonl`; legacy `.jsonl.zst` sessions
  are listed but flagged if decompression is unavailable on the helper host.

### Existing CLI surface (unchanged, not part of the MCP server)

`codex exec` / `exec resume` / `queue` per the codex-coordination skill
remain the fallback if the bridge is down, and the cheap default for
the Linux host work. The bridge must never silently fall back to `queue` for a
`steer` request — different semantics; it reports Route B unavailable
instead.

## 5. MCP tool surface (v1 proposal)

All tools take `host` (default `the Windows host`; only `the Windows host` implemented in v1).
Read tools burn zero model tokens on the Codex side. Mutating tools are
marked ◆.

| Tool | Route | Notes |
|---|---|---|
| `codex_list_threads` | A, fallback C | Returns thread ID, title, project, status, last activity. Dynamic capability probe result is included in diagnostics, not the normal payload. |
| `codex_read_thread` | A, fallback C; B when available | Bounded: `max_turns` / cursor in, cursor out. Never dumps an unbounded 800-session history. |
| `codex_get_thread_status` | C first (cheapest), then B `thread/loaded/list` | idle / running (+ current turn ID) / unknown, with the signal it came from (rollout length, loaded list). |
| `codex_list_projects` | A | As exposed by the pipe. |
| ◆ `codex_send_message` | A (`send_message_to_thread`) | Requires: exact thread ID, message text, caller-supplied idempotency key. Verifies delivery after dispatch (§8). Semantics reported honestly: turn-boundary unless a test proves more. |
| ◆ `codex_steer_turn` | B only | Requires thread ID + `expectedTurnId` (the tool fetches live state first and shows the user/Muse the current turn if not supplied). Refuses on mismatch, on idle thread (suggests `turn/start` path instead), and for non-allowlisted threads. |
| ◆ `codex_interrupt_turn` | B only | Same allowlist + live-state check as steer. |
| ◆ `codex_start_turn` | B only | For an idle allowlisted thread on the shared server; kept separate from `send_message` so the two delivery semantics never blur. |

Deferred (not v1, each needs its own go-ahead): `set_thread_title` /
`set_thread_archived` as MCP tools (Route A can carry them; expose only
when a use case exists), `thread/compact/start`, approval answering,
the Linux host as a target host, any streaming/event subscription tool (v1 polls
status deterministically instead — cheaper and sufficient).

## 6. Token / secret handling

- **Subscription auth only.** The bridge never sees, copies, prints, or
  stores ChatGPT credentials, API keys, or session tokens. Every mutating
  test session still runs the skill's preflight (`codex login status` =
  ChatGPT; `OPENAI_API_KEY` / `CODEX_API_KEY` unset — checked as set/unset
  only, never values). the user does all sign-ins.
- **Route B Bearer token** is the only new secret this project creates:
  - Generated on the Windows host (cryptographically random, ≥32 bytes) at endpoint
    setup time — that step is part of the §7 gate.
  - Stored **only** in a token file on the Windows host under
    `%USERPROFILE%\.codex\` (exact path taken from the fork's wiring during
    the Route B spike), with the file ACL restricted to the user's Windows
    user. Never copied to Muse's VM, never in this repo, chat, project
    log, or memory. The helper reads it in-process on the Windows host; only
    operation results cross SSH.
  - Rotation = regenerate file + restart endpoint; documented as a runbook
    step when Route B is built. A suspected leak is reported to the user, not
    silently rotated (rotation invalidates his fork's client too, if it
    shares the file — to be confirmed in the spike).
- **SSH:** existing key (`~/.ssh/id_ed25519` on Muse's VM) and the 3130
  proxy recipe only. Proxy credentials are never printed or logged.
- **Logging hygiene:** bridge logs record tool name, thread ID, request ID,
  route, outcome, and byte/token counts where the protocol reports them —
  never message bodies by default, never tokens or credentials. Message
  bodies are logged only for disposable test threads during the test plan.

## 7. Shared app-server endpoint — lifecycle proposal (GATED)

Nothing in this section is enabled by approval of this design alone. The
Route B spike (read-only, reading the fork checkout) comes first; then the
exact start command, token path, and config changes are presented in this
chat for the user's explicit go-ahead before anything is started persistently.

Proposed lifecycle, in order of preference:

1. **On-demand, foreground, loopback-only (recommended for all testing).**
   Started manually per test session (by the user, or by the helper over SSH
   in the user's user context if the spike shows that works), bound to
   `ws://127.0.0.1:<port>` only — never `0.0.0.0`, never a tailnet
   interface. Muse reaches it only indirectly, through the helper on
   the Windows host. Stops when the test session ends; nothing survives a reboot.
2. **On-demand via a named start/stop script** on the Windows host (still no
   autostart): same binding, script + token file paths documented in the
   project runbook. Installed only on the user's go-ahead.
3. **Scheduled Task at logon (persistent)** — only if on-demand proves too
   frictionful in real use, and only on a separate, explicit go-ahead in
   this chat naming the task. This design recommends against starting here.

Exposure rule for every option: loopback on the Windows host only. If a future need
for direct tailnet reachability ever appears, it is a new design decision,
not an extension of this one.

## 8. Safety, idempotency, and verification

- **Disposable-thread rule.** All write/steer/interrupt testing uses
  threads created for this project, titled with the prefix
  `[MCP-BRIDGE TEST 2026-12-07]` (date updated per test day). No existing
  Desktop conversation is modified or deleted — ever — except on the user's
  explicit instruction naming that thread in this chat.
- **Idempotency (donor: fork `request-replay.ts` — "reserve before
  dispatch").** Every mutating call carries a caller-generated request ID.
  The bridge records `request_id → {tool, thread_id, state}` in its ledger
  **before** dispatch; a retry with the same ID returns the recorded
  outcome instead of re-sending. A call whose outcome is *unknown*
  (timeout, SSH drop) is resolved by checking thread state (Route C rollout
  / Route A read) before any retry — never by blind resend.
- **Ledger.** The bridge keeps its own JSONL ledger in
  `~/workspace/projects/codex-mcp-bridge/hidden_files/bridge-ledger.jsonl`
  (request ID, tool, host, thread ID, route, timestamps, outcome,
  verification result). It complements — does not replace — the
  codex-coordination delegation ledger.
- **Verification after every mutation,** strongest signal first:
  1. Protocol response / receipt from the pipe or app-server.
  2. Re-read of the thread (Route A/B) showing the message / new state.
  3. Rollout length growth + parsed payload (Route C).
  A tool returns `verified: true` only when at least signal 1 **and** one
  of 2–3 agree; otherwise it returns the partial state honestly.
- **One writer rule.** The bridge refuses a send/steer if the target
  thread's state cannot be determined, and never runs two mutating calls
  against the same thread concurrently (per-thread lock in the MCP server).
- **Fail closed on protocol drift.** If the pipe probe does not find
  `send_message_to_thread` in `codex_app`, or a Route B schema/method is
  missing, the affected tools report unavailable with the probe evidence.
  No guessing at renamed methods. (This is also the Desktop-update story:
  after any Codex/Desktop update, Milestone 2's read-only probe is re-run
  before mutating tools are trusted again. Codex is **not** upgraded by
  this project on either host.)

## 9. Failure modes

| Failure | Detection | Bridge behaviour |
|---|---|---|
| Desktop not running on the Windows host | No `codex-app-tools-*` pipe qualifies | Reads fall back to Route C; sends report Route A unavailable (no silent `queue` fallback) |
| Multiple / stale pipe candidates | Probe each; accept only `codex_app` + `send_message_to_thread` hosts | If >1 qualifies, use the one whose `list_threads` succeeds; log all candidates; fail closed if ambiguous |
| the Windows host off, or booted to Linux (the dual-boot host) | SSH timeout / host OS mismatch | Report host unavailable; no retry loop |
| Tunnel misconfigured (proxy port ≠ 3130) | SSH connects but closes silently (known signature) | Report the known signature and the fix; do not thrash |
| Shared app-server not running (Route B) | WS connect refused on loopback (via helper) | Steer/interrupt report Route B unavailable with the §7 start step named; reads/sends unaffected |
| Token missing / rejected | Helper-side auth failure (value never logged) | Report token-file problem on the Windows host; stop Route B attempts until the user re-approves setup |
| `expectedTurnId` mismatch | Live-state check before steer | Refuse; return the actual current turn ID/state so the caller can decide |
| Turn ends between check and steer | Server error on `turn/steer` | Report as raced-and-refused; do not convert to `turn/start` automatically |
| Active-writer conflict (`already has an active writer`) | Server error string (fork maps this distinctly) | Surface as its own outcome; no retry |
| Unknown outcome (SSH drop mid-mutation) | No result within timeout | Mark ledger entry `unknown`; resolve via Route C/A state check before any retry (§8) |
| Legacy rollout is `.jsonl.zst` | Extension check in Route C | List + flag; decompress only if a tool is present on the reading host |
| The Windows host sandbox DLL-init error `0xC0000142` | Seen in *delegated runs*, not a bridge transport error | Out of bridge scope; noted because steered Desktop turns may hit it — verification (§8) is what catches a turn that failed this way |
| Desktop / Codex updated under us | Probe/schema drift | Fail closed (§8); re-run Milestone 2 probe |

## 10. Test plan (disposable threads only)

Each phase is reported in this chat before the next begins. Model-turn
budget is kept frugal: deterministic probes first, test turns batched.

- **T0 — Donor re-read (no host contact).** Read the five donor files on
  the Windows host's checkout over SSH (read-only file reads) and extract exact
  constants: pipe probe shapes, framing, token file path/format, shared
  server start/config wiring. Output: `docs/donor-notes.md`. This is also
  the Route B spike from §4/§7.
- **T1 — Read-only pipe proof (= Milestone 2).** From Muse's VM over SSH:
  enumerate the Windows host's pipes, run the `tools/list` probe, call `list_threads`
  against the live Desktop. **No messages sent.** Report exactly what the
  pipe exposes (namespaces, tool names, thread count/shape) in this chat.
- **T2 — Read tools.** `codex_list_threads` / `codex_read_thread` /
  `codex_get_thread_status` against live Desktop + one historical thread
  via Route C. Compare pipe read vs rollout read for the same thread;
  they must agree on title, turn count, and last message.
- **T3 — Send to a disposable thread.** the user (or the bridge, if Route A
  permits creation — otherwise the user) creates `[MCP-BRIDGE TEST …]`
  thread; bridge sends one message; verify per §8; the user confirms the
  message is visible in Desktop. Then a second send with a **reused
  idempotency key** must not duplicate the message.
- **T4 — Shared endpoint stand-up (GATED, §7).** Present exact commands
  from T0; on the user's go-ahead, start on-demand loopback endpoint; helper
  connects with token; `thread/loaded/list` + `thread/read` succeed.
- **T5 — Steer + interrupt on a disposable thread.** Start a long-running
  turn on the test thread (a prompt designed to run several minutes);
  `codex_steer_turn` with the correct `expectedTurnId` mid-turn → turn
  output reflects the steered instruction; repeat with a deliberately
  wrong `expectedTurnId` → refusal; `codex_interrupt_turn` on a second
  long turn → turn stops, thread idle. the user confirms in Desktop.
- **T6 — Failure drills.** Desktop closed → Route C reads still answer,
  sends fail cleanly. Endpoint stopped → steer fails cleanly. SSH dropped
  mid-send (simulated) → ledger `unknown` resolved by state check, no
  duplicate on retry.
- **T7 — Cost check.** Log input/output tokens reported for T3/T5 turns;
  confirm read/status tools consumed zero model tokens.

Acceptance for the project overall: T1–T3 and T5 pass with evidence in
this chat, T6 fails cleanly (no duplicates, no silent wrong-route
deliveries), and the user confirms Desktop-side visibility at T3 and T5.

## 11. Build order

1. **This design** → the user's review. ← *current step*
2. **T0 donor re-read + T1 read-only proof** (Milestone 2) → report.
3. MCP server skeleton (VM) + the Windows host helper, Route A/C read tools (T2).
4. `codex_send_message` + idempotency ledger (T3).
5. Route B spike report → **the user's go-ahead on endpoint lifecycle** →
   endpoint + steer/interrupt/start tools (T4–T5).
6. Failure drills (T6), cost check (T7), runbook in `docs/RUNBOOK.md`,
   and a proposed update to the codex-coordination skill (deployed only
   on the user's approval, per his standing rule).

## 12. Decisions needed from the user at design review

1. **Tool surface (§5):** approve as proposed, or trim/expand? (The
   send/steer/start separation is deliberate — say if you'd rather have
   one combined "post to thread" tool.)
2. **Route B scope (§4/§7):** approval answering stays *surface-only* in
   v1 — confirm. And the managed-thread allowlist starts with test
   threads only — confirm, or name another starting scope.
3. **Endpoint lifecycle (§7):** on-demand loopback (option 1) as the
   testing posture — confirm; persistent Scheduled Task remains a
   separate later go-ahead either way.
4. **the Linux host:** out of v1 scope — confirm, or pull it in as a second
   target now (it has no Desktop; it would be Route B / status only, and
   it still has no Node for a TS helper — a real cost to weigh).

---
*Provenance: established facts are from the 2026-12-07 verification and
investigations 5–8 reports and the deployed codex-coordination skill, as
cited in §2. Everything else in this document is proposal, not verified
fact — in particular, Route A's exact send semantics and Route B's
endpoint wiring remain to be proven by T0/T1 and the §4 spike.*
