// launch-server.mjs — runs ON the Windows host. Starts the shared app-server
// detached (on-demand test instance only; no persistence, no autostart):
//   codex app-server --listen ws://127.0.0.1:39177
//     --ws-auth capability-token --ws-token-file <bridge dir>\ws-token.txt
// Logs go to app-server.log / app-server.err.log in the bridge dir.
// Prints the child PID as JSON. Stop it with stop-server.mjs / taskkill.
import { spawn } from 'node:child_process';
import { openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const dir = join(homedir(), 'codex-mcp-bridge');
const out = openSync(join(dir, 'app-server.log'), 'a');
const err = openSync(join(dir, 'app-server.err.log'), 'a');
// Note: Node on Windows cannot spawn a .cmd shim directly (EINVAL);
// route through cmd.exe /c, which resolves codex -> codex.cmd.
const child = spawn('cmd.exe', [
  '/c', 'codex', 'app-server',
  '--listen', 'ws://127.0.0.1:39177',
  '--ws-auth', 'capability-token',
  '--ws-token-file', join(dir, 'ws-token.txt'),
], { detached: true, windowsHide: true, stdio: ['ignore', out, err], cwd: dir });
child.unref();
writeFileSync(join(dir, 'app-server.pid'), String(child.pid));
console.log(JSON.stringify({ started: true, pid: child.pid, listen: 'ws://127.0.0.1:39177' }));
