# Milestone 2 — Read-Only Pipe Proof (T1)

**Date:** 2026-12-07, run 09:01:53 UTC (03:01 CT) · **Result: PASS**
**Scope honored:** enumeration + `tools/list` probe + `list_threads` +
`list_projects` only. **No messages sent, no mutating tool called.**
Instrument: `scripts/probe-pipe.mjs` (Node 24 on the Windows host), run over the
verified SSH/3130 route. Raw result: `hidden_files/probe-result-2026-12-07.json`
(copy retrieved from the Windows host; original + probe script remain in the Windows host's home).

## What was done

1. **T0 donor re-read first.** Fetched from the on-disk fork checkout on
   the Windows host: `desktop-native-pipe.ts`, `native-frame-reader.ts`,
   `codex-desktop.ts`. Extracted the exact protocol (see
   `docs/donor-notes.md`): 4-byte LE length-prefixed JSON-RPC (8 MiB cap),
   `tools/list` probe with `{threadStartKind: 'all'}`, acceptance =
   `send_message_to_thread` present in namespace `codex_app`, and
   `tools/call` shaped `{arguments, callerSource: 'codex', callId,
   namespace: 'codex_app', threadId: <caller>, tool, turnId: callId}`.
2. **Probe run** against the live Desktop. Caller identity for the
   read-only calls was the disposable T-A verification thread
   `<thread-id>` (created by the 2026-12-07 test
   suite, not one of the user's working threads).

## Exactly what the pipe surface looks like tonight

- **287 named pipes** on the Windows host at probe time; **71** are `codex-*`:
  1 × `codex-app-tools-*`, 14 × `codex-browser-use-*`, the rest
  `codex-mcp-*` / `codex-computer-use-*`.
- **15 candidates** matched the fork's prefixes. The 14 browser-use pipes
  all reject the probe cleanly: `No handler registered for method:
  tools/list`. Exactly **one pipe qualified**:
  `\\.\pipe\codex-app-tools-<thread-id>`
- **`tools/list` on the accepted pipe returns 62 tools, all in namespace
  `codex_app`.** Full list: create_worktree, attach_worktree,
  archive_worktree, restore_worktree, get_worktree_creation_status,
  update_running_summary, read_pull_request_check_diagnostics,
  automation_update, request_environment_input, finalize_environment,
  open_in_codex, compile_latex_document, create_latex_project,
  fire_confetti, navigate_to_codex_page, read_thread_terminal,
  check_app_update, get_usage_limits, consume_usage_reset,
  read_page_reference, connect_spaces_artifact, create_spaces_artifact,
  share_thread, load_workspace_dependencies, capture_screen_context,
  end_realtime_voice_call, transfer_voice_call, fork_thread,
  handoff_thread, get_handoff_status, list_projects,
  list_cloud_environments, **create_thread**, **list_threads**,
  list_archived_threads, **read_thread**, **wait_threads**,
  **send_message_to_thread**, set_thread_speed, delete_thread,
  set_thread_archived, set_thread_title, set_thread_read_state,
  update_sidebar_preferences, move_thread_to_project,
  create_sidebar_section, rename_sidebar_section, delete_sidebar_section,
  move_project_to_sidebar_section, move_thread_to_sidebar_section,
  reorder_section, reorder_sidebar_projects, reorder_sidebar_sections,
  complete_conversational_onboarding_task,
  complete_sidebar_onboarding_checklist_task, request_option_picker,
  request_onboarding_input, setup_codex_step, create_attachment,
  remove_attachment, list_attachments, uninstall_plugin.
- **Key schemas match the design's assumptions exactly:**
  - `send_message_to_thread`: props `threadId, hostId, prompt, model,
    thinking`; required `threadId, prompt` — identical to the fork's
    `supportsAppToolsInput` check.
  - `read_thread`: `threadId` required; `cursor, itemCursor, itemLimit,
    turnLimit, includeTurns, includeOutputs, maxOutputCharsPerItem`
    optional (bounded reads are natively supported).
  - `list_threads`: all props optional (`mode, source, projectId, hostId,
    archived, cursor, limit`).

## list_threads / list_projects results (live Desktop)

- `list_threads` → **success: true**. Payload keys: `threads, nextCursor`.
  **50 threads** returned at limit 50 (a `nextCursor` exists — there are
  more), 0 pinned in this page. Statuses: **3 idle, 47 notLoaded**, none
  reported running at probe time. Row fields: `id, kind, isUnread,
  projectId, hostId, status, cwd, createdAt, updatedAt, title, summary`.
  First rows include "Check a private git server blockers" (idle), "Summarize Codex
  Anywhere for Muse" (idle), and the T-C test thread `<thread-id>`
  "Respond to greeting" (idle).
- `list_projects` → **success: true**, 3 local projects: "3D Texture Pack
  Viewer", "Adelheid", "Project Weaver".
- Zero errors recorded during the probe. Zero model tokens consumed
  (all three calls are host-side reads).

## Findings that change the plan (for the better)

1. **`create_thread` exists on the pipe** (props `title, prompt, target,
   model, thinking`; required `prompt, target`). The bridge may be able to
   create its own disposable test threads for T3 instead of asking the user
   to create them in Desktop. Its `target` shape must be read from the
   full input schema before use — not yet done.
2. **`wait_threads`** (`targets, timeoutMs`) exists — a native wait/poll
   primitive that may make post-send verification cheaper than rollout
   watching alone. Semantics unproven; candidate for T2/T3 testing.
3. The pipe surface is **much wider than the bridge needs** (sidebar
   reordering, worktrees, LaTeX, confetti…). The design's minimal tool
   surface stands: the MCP server will expose only the §5 subset and
   never pass through arbitrary pipe tools.

## Left behind on the Windows host

`%USERPROFILE%\mcp-bridge-probe.mjs`, `probe-result.json`,
`probe-error.txt` (empty). No Desktop state changed; no thread was
written to. The probe script is also kept in this repo at
`scripts/probe-pipe.mjs`, with the SSH wrappers at `scripts/the Windows host-ssh.sh`
/ `scripts/the Windows host-scp.sh` (credentials derived from the environment at
runtime, never stored).

## Next

Milestone 3 (design §11 step 3): MCP server skeleton on Muse's VM +
the Windows host helper implementing the Route A read tools (`list_threads`,
`read_thread`, `get_thread_status` via pipe + rollout fallback), tested
per T2 — including a pipe-vs-rollout agreement check on the same thread.
