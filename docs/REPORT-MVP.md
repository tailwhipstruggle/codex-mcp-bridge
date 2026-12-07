# MVP Report — Three-Repo Codex Control Stack

**Date:** 2026-12-07 · **Status: MVP complete, awaiting the user's accept decision**

## What was asked

Iterate across the three repos until a solid MVP is fully proven out,
test deployment across Muse and here, validate that Codex Anywhere
works with the new refactor and core, then stand by for the accept
decision.

## The three repos

| Repo | State | Head |
|---|---|---|
| `codex-control-core` (the Windows host `Documents\Projects\`) | v0.2.1, committed | `dc539b4` |
| `codex-mcp-bridge` (the Windows host `Documents\Projects\`) | committed | see below |
| `codex-anywhere` (fork, dated session folder) | changes in working tree, **not committed** (tree carries the user's own in-flight work) | — |

## Core v0.2.x — what changed

- `FrameReader` + `encodeFrame` exported — the fork's `NativeFrameReader`
  ported back into the core; `PipeClient` now parses through it.
- `connectAppServer` accepts `onNotification` / `onServerRequest` hooks;
  `WsClient.respond` / `respondError` answer server→client requests
  (the approval surface Anywhere's controls need) — additive; bridge
  behavior unchanged.
- TypeScript declarations for every module, renamed to `.d.mts` in
  v0.2.1 so NodeNext-resolution consumers resolve them.
- Unit tests (`npm test`): frame codec round-trips (byte-by-byte,
  split mid-body, oversize/zero headers, consume-stop) + rollout
  fixture. **9/9 pass on the VM and on the Windows host** (one cross-platform fix:
  the fixture sets `USERPROFILE` as well as `HOME`).

## Anywhere — integration and validation

- Baseline before changes: **705/705 tests, typecheck:node clean.**
- Core vendored at `vendor/codex-control-core/` (+ `VENDOR.md` with
  provenance and refresh procedure).
- `src/connector/native-frame-reader.ts` is now a re-export shim of the
  core `FrameReader`; `desktop-native-pipe.ts` frames via core
  `encodeFrame` and takes `MAX_FRAME_BYTES` from the core. Both
  consumers of the codec (app-tools pipe + owner/follower input pipe,
  including its 32 MiB state-stream budget) run on the core.
- After changes: **705/705 tests, typecheck:node exit 0** — identical
  to baseline.
- Live smoke (`scripts/smoke-desktop-core.ts`): the fork's own
  `CodexDesktopClient` listed 5 threads + 3 projects from live Desktop
  through the migrated codec.
- **Interop proof** (`scripts/smoke-interop.ts` + bridge
  `tests/interop-bridge.mjs`): bridge created thread
  `<thread-id>` on the shared server and ran turn 1
  (→ `BRIDGE-FIRST-TURN`); the fork's unmodified
  `SharedAppServerControls` read the thread, started turn 2, steered
  it mid-flight; bridge verified via pipe read + rollout: turn 2's
  final text exactly `FORK-STEER-OK`. First attempt surfaced a real
  finding: the fork's `watch()` cannot read a server-born thread
  before its first turn materializes a rollout (`thread/read` is
  rejected) — the bridge's first-turn-then-handover sequence is the
  working pattern.
- Deliberately NOT migrated: pipe discovery (`codex-desktop.ts`) and
  the shared-server transport (`shared-app-server-controls.ts`) —
  both files carry the user's uncommitted in-flight work; the core hooks
  they need now exist, and `VENDOR.md` records the remaining steps.

## Bridge — revalidation on core v0.2.x

- Vendored core refreshed (`scripts/sync-core.mjs`), helper redeployed
  to the Windows host, live regression (`tests/deploy-and-regress.mjs`):
  `list_threads` and rollout read pass through the real MCP server,
  zero model tokens.

## Deployment across Muse

- There is no MCP settings pane for local stdio servers in this Muse
  environment (per `~/docs/connectors.md`, app MCP servers are reached
  through the hosted custom-connector flow, which requires a public
  endpoint — incompatible with the bridge's loopback-only posture).
  The deployable form here is a CLI Muse drives directly:
  `scripts/bridge-cli.mjs` (list/read/rollout/status/create/send/
  start/steer/interrupt), spawning the MCP server per call.
- **In-chat proof, driven from the Codex MCP Bridge chat via the CLI:**
  created shared thread `<thread-id>`, started a counting turn, read
  the live turn id from `status`, steered with that id
  (`{"steered": true}`), turn completed, rollout
  `lastAssistantText` exactly `CLI-STEER-OK`.
- The `codex-coordination` skill now documents the bridge as deployed
  (writer rule in its corrected form, CLI map, costs, failure
  signatures). Backup of the pre-MVP skill:
  `~/workspace/custom-skills/codex-coordination/SKILL.md.bak-2026-12-07-premvp`.

## Guardrails held throughout

- No persistent service/scheduled task installed; the shared server
  was started per test and stopped after each proof.
- Sends/steers only on bridge-registered test threads; no existing
  Desktop conversation modified. New test threads from the MVP work:
  `<thread-id>` (interop), `<thread-id>` (CLI proof). None archived or
  deleted.
- Token file untouched and never printed; subscription auth only.
- Model spend for the MVP proofs: three the Windows host turns (bridge first
  turn, fork-steered turn, CLI-steered turn) plus the earlier
  acceptance turns — all on disposable threads.

## Known limits (unchanged, restated)

- Steering requires the turn to run on the shared app-server;
  Desktop-born threads are writer-held (see RUNBOOK writer rule).
- Anywhere discovery/transport migration remains for when GUI work
  resumes.
- GitHub remotes/pushes and the a private git server remote are still pending
  the user's word (a private git server admin key still unfound).
