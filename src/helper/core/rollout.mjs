// rollout.mjs — Codex Control Core: rollout JSONL reading (Route C).
// Finds a thread's on-disk rollout under ~/.codex/sessions and returns a
// bounded summary: counts, timestamps, first user / last assistant text.
// Read-only; works with Desktop closed.
// Extracted verbatim from the Codex MCP Bridge helper, 2026-12-07.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ---------- rollout (Route C, read-only) ----------
export async function findRollout(threadId) {
  const root = join(homedir(), '.codex', 'sessions');
  const matches = [];
  async function walk(dir, depth) {
    if (depth > 4) return;
    let entries; try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p, depth + 1);
      else if (e.name.includes(threadId)) matches.push(p);
    }
  }
  await walk(root, 0);
  matches.sort((a, b) => (a.endsWith('.zst') ? 1 : 0) - (b.endsWith('.zst') ? 1 : 0));
  return matches[0] || null;
}

export function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('');
}

export async function rolloutSummary(threadId) {
  const path = await findRollout(threadId);
  if (!path) return { found: false };
  const info = await stat(path);
  const base = { found: true, path, bytes: info.size, compressed: path.endsWith('.zst') };
  if (base.compressed) return { ...base, parsed: false, note: 'legacy .jsonl.zst rollout; not parsed by this helper' };
  const raw = await readFile(path, 'utf8');
  const lines = raw.split('\n').filter((l) => l.trim());
  let meta = null, turnContexts = 0, firstTs = null, lastTs = null;
  const byType = {}; const byRole = {};
  let firstUser = null, lastAssistant = null, userCount = 0, assistantCount = 0;
  for (const line of lines) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    byType[row.type || '?'] = (byType[row.type || '?'] || 0) + 1;
    if (row.timestamp) { if (!firstTs) firstTs = row.timestamp; lastTs = row.timestamp; }
    if (row.type === 'session_meta') meta = row.payload || null;
    if (row.type === 'turn_context') turnContexts++;
    if (row.type === 'response_item' && row.payload?.type === 'message') {
      const role = row.payload.role || '?';
      byRole[role] = (byRole[role] || 0) + 1;
      const text = textOf(row.payload.content);
      if (role === 'user') { userCount++; if (firstUser === null && text) firstUser = text.slice(0, 300); }
      if (role === 'assistant' && text) { assistantCount++; lastAssistant = text.slice(0, 500); }
    }
  }
  return {
    ...base, parsed: true, lines: lines.length, byType, turnContexts,
    messagesByRole: byRole, userMessages: userCount, assistantMessages: assistantCount,
    firstUserText: firstUser, lastAssistantText: lastAssistant,
    sessionMeta: meta ? { id: meta.id ?? null, cwd: meta.cwd ?? null, timestamp: meta.timestamp ?? null, originator: meta.originator ?? null } : null,
    firstTimestamp: firstTs, lastTimestamp: lastTs,
  };
}

