#!/bin/bash
set -euo pipefail
directory="$1"
app="$2"
# The configuration is generated locally and readable only by this user.
source "$directory/agent.env"
export BRIDGE_LINK_KEY BRIDGE_WORKSPACE BRIDGE_CODEX BRIDGE_SANDBOX BRIDGE_MODE BRIDGE_FILE_DOWNLOADS
"$BRIDGE_NODE" "$app/bridge.mjs" agent &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM
while kill -0 "$pid" 2>/dev/null; do
  /usr/bin/ssh -N -T -F /dev/null -i "$directory/tunnel" \
    -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o ConnectTimeout=10 -o ExitOnForwardFailure=yes \
    -o ServerAliveInterval=20 -o ServerAliveCountMax=3 \
    -R 127.0.0.1:18732:127.0.0.1:18732 "chatbridge@$BRIDGE_SERVER" &
  tunnel=$!
  trap 'kill "$tunnel" "$pid" 2>/dev/null || true' EXIT
  while kill -0 "$tunnel" 2>/dev/null && kill -0 "$pid" 2>/dev/null; do sleep 2; done
  kill "$tunnel" 2>/dev/null || true
  wait "$tunnel" || true
  sleep 2
done
wait "$pid"
