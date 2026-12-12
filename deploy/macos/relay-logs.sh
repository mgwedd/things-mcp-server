#!/usr/bin/env bash
# Show the Things relay's log, from the container install-relay.sh started.
#
#   deploy/macos/relay-logs.sh               the log so far
#   deploy/macos/relay-logs.sh --follow      keep watching it
#   deploy/macos/relay-logs.sh --tail 50     the last 50 lines
#
# Any arguments go to "docker compose logs". It finds the relay's Colima VM
# by name, so it works from any directory and for any user.

set -euo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

[[ "$(uname -s)" == "Darwin" ]] || { echo "relay-logs: macOS only" >&2; exit 1; }

for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="things-relay"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
[[ -n "$COLIMA" && -n "$DOCKER" ]] || { echo "relay-logs: colima and docker are needed; run install-relay.sh first" >&2; exit 1; }

if ! "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  echo "relay-logs: the $PROFILE VM is not running; start it with: colima start $PROFILE" >&2
  exit 1
fi
DOCKER_HOST="$("$COLIMA" status "$PROFILE" --json | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p')"
[[ -n "$DOCKER_HOST" ]] || { echo "relay-logs: could not find the $PROFILE VM's Docker socket" >&2; exit 1; }
export DOCKER_HOST

if "$DOCKER" compose version >/dev/null 2>&1; then
  exec "$DOCKER" compose -f "$HERE/compose.yaml" logs "$@" relay
fi
exec docker-compose -f "$HERE/compose.yaml" logs "$@" relay
