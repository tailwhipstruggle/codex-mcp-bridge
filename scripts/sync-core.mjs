// sync-core.mjs — refresh the vendored Codex Control Core modules in
// src/helper/core/ from the sibling codex-control-core project.
// The helper deploys to the Windows host as a folder (bridge-helper.mjs + core/),
// zero runtime dependencies; vendoring keeps that property while the
// core lives in its own repo. Run from the bridge project root:
//   node scripts/sync-core.mjs
import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const coreSrc = join(root, '..', 'codex-control-core', 'src');
const dest = join(root, 'src', 'helper', 'core');
const files = ['pipe-client.mjs', 'ws-client.mjs', 'rollout.mjs', 'handover.mjs', 'session.mjs'];
await mkdir(dest, { recursive: true });
for (const f of files) {
  await copyFile(join(coreSrc, f), join(dest, f));
  console.log('synced', f);
}
