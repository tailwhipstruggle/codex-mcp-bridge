#!/bin/bash
pu="${HTTPS_PROXY#*://}"; hp="${pu##*@}"; ph="${hp%:*}"; up="${pu%@*}"
if [ "$up" = "$pu" ]; then AUTH=""; else AUTH=",proxyauth=${up}"; fi
exec scp -o ProxyCommand="socat - PROXY:${ph}:%h:%p,proxyport=3130${AUTH}" \
  -o StrictHostKeyChecking=accept-new -o ConnectTimeout=25 -o BatchMode=yes \
  -i ~/.ssh/id_ed25519 -P 22 "$1" "small@<tailscale-ip>:$2"
