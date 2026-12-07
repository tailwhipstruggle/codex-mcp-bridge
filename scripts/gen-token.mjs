// gen-token.mjs — runs ON the Windows host. Generates the shared app-server
// capability token (64 hex chars) and writes it to
// %USERPROFILE%\codex-mcp-bridge\ws-token.txt. The value is NEVER printed;
// only its length and path are reported.
import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const token = randomBytes(32).toString('hex');
const path = join(homedir(), 'codex-mcp-bridge', 'ws-token.txt');
await writeFile(path, token + '\n', { encoding: 'utf8', mode: 0o600 });
console.log(JSON.stringify({ written: true, path, length: token.length }));
