# start-shared-server.ps1 — runs ON the Windows host via SSH.
# Creates the shared app-server process through WMI (Win32_Process.Create)
# so it is parented to the WMI provider host and survives SSH disconnect —
# the verified the Windows host detached-launch pattern. Prints the new PID as JSON.
$cmd = 'cmd /c "' + $env:USERPROFILE + '\codex-mcp-bridge\run-shared-server.cmd"'
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }
@{ returnValue = $result.ReturnValue; processId = $result.ProcessId } | ConvertTo-Json -Compress
