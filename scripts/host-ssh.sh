#!/bin/bash
# SSH to the Windows host via the runtime proxy on port 3130.
# Target: the "codex-win" alias in ~/.ssh/config (address, user and
# key live there, not in this repo). This ssh build does not read the
# user config by default, so -F names it explicitly. Proxy
# credentials are derived from the environment and never printed.
CFG="$HOME/.ssh/config"
TARGET=$(ssh -F "$CFG" -G codex-win 2>/dev/null | awk '/^hostname /{print $2}')
pu="${HTTPS_PROXY#*://}"; hp="${pu##*@}"; ph="${hp%:*}"; up="${pu%@*}"
if [ "$up" = "$pu" ]; then AUTH=""; else AUTH=",proxyauth=${up}"; fi
exec ssh -F "$CFG" -o ProxyCommand="socat - PROXY:${ph}:${TARGET}:22,proxyport=3130${AUTH}" \
  -o StrictHostKeyChecking=accept-new -o ConnectTimeout=25 -o BatchMode=yes \
  codex-win "$1"
