# Step 3 design (BUILT 2026-12-07 — the operator approved via decision board: build, 15-min poll)

Codex-initiated contact: a mailbox on the Windows host plus a
Muse-side watcher that wakes Muse when something lands. This is
the return path the prior-art research found no hosted-agent
version of; the design below terminates it at machinery Muse
controls, which is the only shape available.

## Pieces

1. **Mailbox** — append-only JSONL at
   `%USERPROFILE%\codex-mcp-bridge\mailbox.jsonl` on the Windows
   host (same idiom as the bridge ledger; no new daemon, no
   listener, no network surface). Entries:
   `{ id, ts, from, kind: note|question|handoff, body, replyTo? }`
   plus `ack` entries written by the Muse side (see 4).

2. **Drop path (Codex side)** — `mailbox-drop.mjs` in the helper
   directory: `node mailbox-drop.mjs --from <label> --kind note --
   "text"`. Any of the user's Codex sessions on the host can run it;
   it appends one entry and prints the entry id. A one-paragraph
   note in the codex-coordination skill tells future Codex
   sessions the channel exists (skill edits need the operator's approval,
   as before).

3. **Read path (Muse side)** — two helper ops: `mailbox_status`
   (entry count + last id; cheap, for polling) and `mailbox_read`
   (entries after a given id). The Muse side keeps its watermark
   (last consumed id) in `hidden_files/mailbox-watermark.json`.

4. **Wake-up** — a Muse runtime hook polls `mailbox_status`
   every few minutes; when the count moves past the watermark it
   wakes this chat with the new entries. On consuming an entry,
   Muse appends an `ack` entry via a `mailbox_ack` helper op, so
   the Codex side can observe consumption by reading the file —
   the loop closes with machinery that already exists (the ack is
   also mentioned in the next bridge send to that thread, when one
   happens naturally).

5. **Trust posture (load-bearing)** — mailbox content is
   agent-generated text, i.e. untrusted input. A deposited message
   is never the user's instruction: on wake, Muse relays it to the user
   or assesses it, and acts only within the user's own standing
   instructions. The drop path is a local file write by the user's own
   agents on his own machine; nothing new is exposed remotely.

## Tests

- Mailbox module unit tests: append, read-after-id, ack round-trip,
  malformed-line tolerance.
- Drop script smoke on the host; watcher dry-run against a seeded
  mailbox; one live end-to-end (a Codex test thread drops a note,
  the hook wakes Muse, Muse acks, the ack is visible host-side).

## Decisions the operator owns before the build

- Creating the polling hook (a persistent automation) — his
  go-ahead, per the standing rule for scheduled/persistent work.
- The codex-coordination skill note for Codex sessions.
- Poll interval (suggestion: 5 minutes; the mailbox is for
  asynchronous hand-offs, not live chat).
