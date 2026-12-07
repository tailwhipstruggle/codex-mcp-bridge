// t7-tokens.mjs — runs ON the Windows host. Per-turn token accounting for one
// thread's rollout: walks turn_context boundaries and reports each
// turn's final cumulative total_token_usage plus the per-turn delta
// (input / cached_input / output / reasoning_output). Read-only.
import { readFile } from 'node:fs/promises';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const threadId = process.argv[2];
const base = join(homedir(), '.codex', 'sessions');
let file = null;
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.includes(threadId)) file = p;
  }
};
if (existsSync(base)) walk(base);
if (!file) { console.log(JSON.stringify({ found: false })); process.exit(0); }

const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
const turns = [];
let cur = null;
for (const line of lines) {
  let ev; try { ev = JSON.parse(line); } catch { continue; }
  const p = ev.payload || {};
  if (ev.type === 'turn_context') { cur = { turnId: p.turn_id || null, totals: null }; turns.push(cur); }
  if (ev.type === 'event_msg' && p.type === 'token_count' && p.info?.total_token_usage && cur) {
    cur.totals = p.info.total_token_usage;
    cur.last = p.info.last_token_usage || null;
  }
}
const out = [];
let prev = null;
for (const t of turns) {
  if (!t.totals) { out.push({ turnId: t.turnId, note: 'no token_count (interrupted?)' }); continue; }
  const d = (k) => prev ? (t.totals[k] || 0) - (prev[k] || 0) : (t.totals[k] || 0);
  out.push({
    turnId: t.turnId,
    input: d('input_tokens'), cachedInput: d('cached_input_tokens'),
    output: d('output_tokens'), reasoningOutput: d('reasoning_output_tokens'),
    total: d('total_tokens'),
  });
  prev = t.totals;
}
console.log(JSON.stringify({ found: true, turns: out, finalCumulative: prev }, null, 1));
