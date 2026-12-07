#!/bin/bash
# Upload a file to the Windows host (alias "codex-win", see host-ssh.sh).
CFG="$HOME/.ssh/config"
TARGET=$(ssh -F "$CFG" -G codex-win 2>/dev/null | awk '/^hostname /{print $2}')
pu="${HTTPS_PROXY#*://}"; hp="${pu##*@}"; ph="${hp%:*}"; up="${pu%@*}"
if [ "$up" = "$pu" ]; then AUTH=""; else AUTH=",proxyauth=${up}"; fi
exec scp -F "$CFG" -o ProxyCommand="socat - PROXY:${ph}:${TARGET}:22,proxyport=3130${AUTH}" \
  -o StrictHostKeyChecking=accept-new -o ConnectTimeout=25 -o BatchMode=yes \
  "$1" "codex-win:$2"
