#!/bin/bash
# the Windows host SSH via runtime proxy port 3130 (credentials derived from env, never printed)
pu="${HTTPS_PROXY#*://}"; hp="${pu##*@}"; ph="${hp%:*}"; up="${pu%@*}"
if [ "$up" = "$pu" ]; then AUTH=""; else AUTH=",proxyauth=${up}"; fi
exec ssh -o ProxyCommand="socat - PROXY:${ph}:%h:%p,proxyport=3130${AUTH}" \
  -o StrictHostKeyChecking=accept-new -o ConnectTimeout=25 -o BatchMode=yes \
  -i ~/.ssh/id_ed25519 -p 22 small@<tailscale-ip> "$1"
