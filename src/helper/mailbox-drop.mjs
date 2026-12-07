#!/usr/bin/env node
// mailbox-drop.mjs — deposit a message in the bridge mailbox for
// Muse (Codex-initiated contact, step 3). Runs on the Windows host;
// any local Codex session can invoke it:
//
//   node mailbox-drop.mjs --from <label> [--kind note|question|handoff]
//                         [--reply-to <entry-id>] "message text"
//
// Appends one JSONL entry to %USERPROFILE%\codex-mcp-bridge\mailbox.jsonl
// and prints the entry id. The mailbox is a local file: no network,
// no daemon. Muse polls it, relays/assesses what it finds (a deposit
// is never an instruction from the user), and appends an ack entry
// when it has consumed a message — check the file for
// {"kind":"ack","acks":[<your entry id>]} to see consumption.
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const opts = { kind: 'note' };
const words = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--from') opts.from = argv[++i];
  else if (a === '--kind') opts.kind = argv[++i];
  else if (a === '--reply-to') opts.replyTo = argv[++i];
  else words.push(a);
}
const body = words.join(' ').trim();
if (!opts.from) { console.error('mailbox-drop: --from <label> is required'); process.exit(2); }
if (!['note', 'question', 'handoff'].includes(opts.kind)) { console.error('mailbox-drop: --kind must be note|question|handoff'); process.exit(2); }
if (!body) { console.error('mailbox-drop: message text is required'); process.exit(2); }

const dir = join(homedir(), 'codex-mcp-bridge');
mkdirSync(dir, { recursive: true });
const entry = {
  id: randomUUID(),
  ts: new Date().toISOString(),
  from: opts.from,
  kind: opts.kind,
  body,
  ...(opts.replyTo ? { replyTo: opts.replyTo } : {}),
};
appendFileSync(join(dir, 'mailbox.jsonl'), JSON.stringify(entry) + '\n');
console.log(entry.id);
