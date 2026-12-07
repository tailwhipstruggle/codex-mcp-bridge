// Mailbox: drop script + helper ops against a temp HOME (the helper
// resolves the mailbox under ~/codex-mcp-bridge/, so a temp HOME
// isolates the test completely — no Windows host involved).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'bridge-mailbox-'));
// os.homedir() reads HOME on POSIX but USERPROFILE on Windows — set
// both so the test mailbox stays in the temp dir on either platform.
const env = { ...process.env, HOME: home, USERPROFILE: home, BRIDGE_CALLER_THREAD_ID: '0192test-0000-4000-8000-0000000000aa' };
import { fileURLToPath } from 'node:url';
const drop = fileURLToPath(new URL('../src/helper/mailbox-drop.mjs', import.meta.url));
const helper = fileURLToPath(new URL('../src/helper/bridge-helper.mjs', import.meta.url));

function runHelper(op, args = {}) {
  const r = spawnSync(process.execPath, [helper, op], { input: JSON.stringify(args), encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  const last = r.stdout.trim().split('\n').pop();
  return JSON.parse(last);
}
function runDrop(args) {
  const r = spawnSync(process.execPath, [drop, ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('drop -> status -> read -> ack round trip', async () => {
  const s0 = runHelper('mailbox_status');
  assert.equal(s0.data.count, 0);

  const id1 = runDrop(['--from', 'test-session', '--kind', 'question', 'does the bridge see this?']);
  assert.match(id1, /^[0-9a-f-]{36}$/);
  const id2 = runDrop(['--from', 'test-session', 'second note']);
  assert.ok(existsSync(join(home, 'codex-mcp-bridge', 'mailbox.jsonl')));

  const s1 = runHelper('mailbox_status');
  assert.equal(s1.data.count, 2);
  assert.equal(s1.data.lastId, id2);

  const all = runHelper('mailbox_read');
  assert.equal(all.data.entries.length, 2);
  assert.equal(all.data.entries[0].body, 'does the bridge see this?');
  assert.equal(all.data.entries[0].kind, 'question');

  const after = runHelper('mailbox_read', { afterId: id1 });
  assert.equal(after.data.entries.length, 1);
  assert.equal(after.data.entries[0].id, id2);
  assert.equal(after.data.watermarkFound, true);

  const ack = runHelper('mailbox_ack', { ids: [id1, id2] });
  assert.deepEqual(ack.data.acked, [id1, id2]);
  const raw = readFileSync(join(home, 'codex-mcp-bridge', 'mailbox.jsonl'), 'utf8').trim().split('\n');
  const ackEntry = JSON.parse(raw[raw.length - 1]);
  assert.equal(ackEntry.kind, 'ack');
  assert.deepEqual(ackEntry.acks, [id1, id2]);

  // Acks do not count as messages.
  const s2 = runHelper('mailbox_status');
  assert.equal(s2.data.count, 2);
});

test('drop validates its arguments', () => {
  const noFrom = spawnSync(process.execPath, [drop, 'hello'], { encoding: 'utf8', env });
  assert.equal(noFrom.status, 2);
  const badKind = spawnSync(process.execPath, [drop, '--from', 'x', '--kind', 'order', 'hello'], { encoding: 'utf8', env });
  assert.equal(badKind.status, 2);
});
