# T5 — Steer + Interrupt on the Shared App-Server

**Date:** 2026-12-07 · **Result: PASS — every element, including the
content check.** Route B is proven end to end: a turn running on the
shared app-server, in a thread that lives in the user's Desktop, can be
steered mid-turn and interrupted, with the `expectedTurnId` guard
enforced by the server.

Approved by the user in the Bridge chat 2026-12-07 (token file kept).
Raw transcript: `hidden_files/t5-result.json`. Test thread:
`<thread-id>` (now 4 turns).

## Sequence (all times UTC, single WS connection, helper op `shared_t5`)

Server restarted the same WMI way as the probe (listening pid 22848 on
127.0.0.1:39177). The Windows host had rebooted at 03:14 CT since the probe —
Desktop came back with a new app-tools pipe, which discovery handled
transparently; the helper and test thread were intact.

| Step | Result |
|---|---|
| `thread/resume` (excludeTurns) | OK — thread status `idle`. **No active-writer error**: an idle thread open in Desktop resumes onto the shared server cleanly. |
| `turn/start` #1 (aquarium, 60 tips) | Turn `01a24fcd-e0bb-…`, `inProgress` within ~3 s |
| `turn/steer` with wrong `expectedTurnId` | **Refused**, server error verbatim: ``expected active turn id `<thread-id>` but found `<thread-id>` `` |
| `turn/steer` with correct id ("stop; reply with exactly three haikus about autumn leaves and nothing else") | Accepted, returned the active turnId |
| Turn #1 completion | `completed` ~12 s after the steer |
| `turn/start` #2 (puppy, 80 tips) | Turn `01a24fce-3303-…`, `inProgress` |
| `turn/interrupt` after ~5 s | Accepted (empty result) |
| Turn #2 final status | **`interrupted`**; thread back to `idle` |

Total wall time for the whole sequence: ~29 seconds.

## The content check (the part that actually proves steering)

Pipe read-back of the thread afterward (Route A verifying Route B):

- **Steered turn:** the turn contains *two* user items — the original
  aquarium prompt and the steer text injected mid-turn — and its final
  agent message is exactly three haikus about autumn leaves ("One red
  maple leaf / Rides the river upside down / Its veins full of sky", …).
  No aquarium content. The steer didn't just return success; it
  replaced the output.
- **Interrupted turn:** reasoning items only, no agent message — the
  interrupt stopped it before any answer text was produced.
- The two earlier T3 turns are untouched below them.

Server notifications during the run included `turn/started` ×2,
`turn/completed` ×2, 710 `item/agentMessage/delta` events (streaming is
observable live if ever wanted), and one `warning` for the thread whose
payload the helper didn't capture — noted, not investigated; nothing in
the run misbehaved.

## Observations for the build-out

- **Pipe read shape differs for shared-server turns.** Route A's
  `read_thread` returned these turns as raw `items` (user item text not
  surfaced the way Desktop-backend turns surface it), where the M3/M4
  summarizer expected the older shape. The bridge's read tool needs a
  shape branch before Route B turns are common. Rollout remains the
  content fallback.
- The app-server spawns the thread's configured MCP servers as its own
  children (the shutdown tree had 21 processes) — server lifecycle is
  heavier than the probe suggested; another reason to keep it
  on-demand.
- The Windows host's reboot (SharedSection heap fix now active) happened between
  the probe and T5; nothing in T5 exercised the sandbox (prompts were
  tool-free by design), so the fix's effect on shared-server tool turns
  is still unverified.

## Shutdown

Process tree killed; nothing listening on 39177 afterward. Token file
kept per the user's instruction. The Windows host's only lasting traces remain the
bridge directory and the test thread's two new turns.

## What this completes

Milestone 5's open question is answered: **steer and interrupt work,
guarded, on a Desktop-visible thread, via a loopback token-authenticated
endpoint that exists only while a test runs.** Remaining from the design
build order: step 6 failure drills (T6) and the T7 cost check, then
wrapping steer/interrupt as MCP tools (`codex_steer_turn`,
`codex_interrupt_turn`) with the same guard discipline — plus the
separate decisions still parked: registering the MCP server in Muse's
own config, and whether the endpoint ever becomes a persistent service
(needs its own explicit approval).
