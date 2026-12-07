# Codex MCP Bridge

MCP server letting Muse coordinate the user's Codex environments — primarily
Codex Desktop threads on the Windows host — with direct list/read, verified send, and
(where the architecture supports it) steer/interrupt of running turns.

This repo is the **Muse-specific layer**. The shared Codex control
protocol (pipe client, app-server WebSocket client, rollout reader)
lives in the sibling **codex-control-core** repo and is vendored here
under `src/helper/core/` (refresh with `scripts/sync-core.mjs`). The
third sibling is the Codex Anywhere GUI (the user's fork), which will
consume the same core when its development resumes.

**Status:** Working, verified end to end 2026-12-07 — read tools (T2),
verified send with idempotency (T3), and steer/interrupt via a shared
app-server (T5) all pass on live Codex Desktop. See [docs/DESIGN.md](docs/DESIGN.md)
and the milestone reports in `docs/`; running log in `PROJECT_LOG.md`.

## Layout

- `docs/` — design doc, donor notes (T0), runbook (later)
- `src/` — MCP server (Muse VM) and the Windows host helper
- `scripts/` — deterministic probes (Milestone 2 read-only proof first)
- `tests/` — test-plan artifacts (disposable threads only)
- `hidden_files/` — bridge ledger and working state (not user-facing)
- `PROJECT_LOG.md` — milestone log for this project

## Docs

- `docs/SETUP.md` — stand the bridge up from a clone, both hosts
- `docs/SMOKE.md` — first-run verification checklist
- `docs/COORDINATION.md` — the operating playbook: routes, the
  writer lock, check-in/check-out, sending discipline, guardrails
- `docs/RUNBOOK.md` — day-to-day operation and failure signatures
- `docs/DESIGN.md` — architecture and route rationale

## Hard constraints

- ChatGPT subscription auth only; never handle API keys or credential values
- No modification/deletion of existing Desktop threads (disposable,
  clearly-labelled test threads only)
- No Codex upgrades on either host
- No persistent service / scheduled task / startup item on the Windows host without
  the user's explicit go-ahead in the Codex MCP Bridge chat, per step
- Shared app-server endpoint: loopback on the Windows host only, token never leaves the Windows host
