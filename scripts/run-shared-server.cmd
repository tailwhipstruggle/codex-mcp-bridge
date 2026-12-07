@echo off
rem run-shared-server.cmd - body of the on-demand shared app-server.
rem Launched via WMI (Win32_Process.Create) so it survives SSH disconnect.
rem Loopback only; capability-token auth; token value never appears here.
cd /d %USERPROFILE%\codex-mcp-bridge
call codex app-server --listen ws://127.0.0.1:39177 --ws-auth capability-token --ws-token-file C:\Users\<user>\codex-mcp-bridge\ws-token.txt >> app-server.log 2>> app-server.err.log
