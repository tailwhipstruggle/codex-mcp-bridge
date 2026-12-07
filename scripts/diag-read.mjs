// diag-read.mjs — diagnostic (runs on the Windows host): raw read_thread item
// shapes for the bridge test thread, to pin down how shared-server
// turns serialize items vs Desktop-backend turns.
import { discoverAppToolsPipe, callToolRaw } from './core/pipe-client.mjs';

const threadId = process.argv[2];
if (!threadId) { console.error('usage: diag-read.mjs <threadId>'); process.exit(2); }
const { client } = await discoverAppToolsPipe();
try {
  const r = await callToolRaw(client, 'read_thread',
    { threadId, turnLimit: 8, includeOutputs: false, maxOutputCharsPerItem: 200 }, threadId);
  const turns = r.payload?.turns || [];
  for (const t of turns) {
    console.log('TURN', t.id, t.status);
    for (const item of t.items || []) {
      const keys = Object.keys(item);
      let contentInfo = null;
      if (Array.isArray(item.content)) {
        contentInfo = item.content.map((c) => ({ keys: Object.keys(c || {}), type: c?.type, textSample: typeof c?.text === 'string' ? c.text.slice(0, 60) : null }));
      }
      console.log('  ITEM', JSON.stringify({ type: item.type, keys, text: typeof item.text === 'string' ? item.text.slice(0, 60) : null, content: contentInfo }));
    }
  }
} finally { client.close(); }
