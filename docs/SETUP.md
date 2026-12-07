# Setup — standing up the bridge from a clone

The bridge spans two machines:

- the **agent host** (where your MCP client / coordinating agent
  runs; any OS with Node 20+), and
- the **Windows host** (the user's machine running Codex Desktop,
  signed in with their ChatGPT subscription).

They are connected by SSH from the agent host to the Windows host.
Everything below assumes that route already works (key auth). The
bridge adds no listeners and no inbound network surface on either
side; the one server it starts (Route B) binds loopback on the
Windows host only and is launched on demand.

## 1. Windows host: deploy the helper

Create `%USERPROFILE%\codex-mcp-bridge\` and copy from this repo:

- `src/helper/bridge-helper.mjs`
- `src/helper/mailbox-drop.mjs`
- the contents of `src/helper/core/` into a `core\` subfolder
  (or run `node scripts/sync-core.mjs` against a sibling
  `codex-control-core` checkout and copy the result)

## 2. Windows host: tokens and registry

Generate two random tokens (64 hex chars each) **on the Windows
host**; their values never leave it:

- `ws-token.txt` — the shared app-server capability token.
- `operator-token.txt` — authorizes real-thread operations.

Restrict both files to the user account (remove ACL inheritance,
grant the user full control). The helper reads them in place.

Create `test-threads.json` in the same directory: a JSON array,
initially `[]`. Bridge-created test threads register themselves
here; the helper's guardrails key off it.

One copy of the operator token also lives on the agent host at
`hidden_files/operator-token.txt` (mode 0600, never committed) —
the bridge CLI reads it to authorize `--real` operations. No other
secret crosses between the hosts.

## 3. Agent host: the MCP server

The server is `src/server/mcp-server.mjs` (dependency-free, stdio).
Two ways to drive it:

- **Bundled CLI** (no MCP registration needed):
  `node scripts/bridge-cli.mjs list` — see `--help`-style usage in
  the file header. The CLI expects the SSH route to be configured
  in `scripts/host-ssh.sh` / `host-scp.sh`; adapt the SSH alias
  there to your environment.
- **Any MCP client:** register a stdio server, e.g.

  ```json
  {
    "mcpServers": {
      "codex-bridge": {
        "command": "node",
        "args": ["/path/to/codex-mcp-bridge/src/server/mcp-server.mjs"]
      }
    }
  }
  ```

## 4. Route B: the shared app-server (on demand)

Start it on the Windows host when you need steer/interrupt or
send-and-wait, stop it when done:

```
codex app-server --listen ws://127.0.0.1:39177 `
  --ws-auth capability-token `
  --ws-token-file %USERPROFILE%\codex-mcp-bridge\ws-token.txt
```

Launch it detached (e.g. via WMI `Win32_Process.Create`) so it
survives the SSH session; record the PID and kill the tree
afterward. Nothing about Route B is persistent.

## 5. Verify

Run the first-run checklist in [SMOKE.md](SMOKE.md). It exercises
every route against disposable test threads and leaves the user's
real conversations untouched.
