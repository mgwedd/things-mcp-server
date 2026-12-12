#!/usr/bin/env bash
# Remove the Things relay installed by install-relay.sh (DECISIONS.md D-016).
#
#   deploy/macos/uninstall-relay.sh           stop the container, the
#                                             things-mcp LaunchAgent and the
#                                             relay's Colima VM, and stop the
#                                             VM starting at login
#   deploy/macos/uninstall-relay.sh --purge   also delete the relay's volumes
#                                             (registered clients, refresh
#                                             tokens, credential hashes), its
#                                             image, the Colima VM itself,
#                                             relay.env, and the agent token
#                                             in your Keychain
#
# Run it as yourself. It asks before turning off Tailscale Funnel. Colima,
# Docker and Compose stay installed; remove them with brew if you like.
# DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PURGE=0
case "${1:-}" in
  "") ;;
  --purge) PURGE=1 ;;
  -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "uninstall-relay: unknown argument $1" >&2; exit 2 ;;
esac

run() {
  if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi
}

[[ "$(uname -s)" == "Darwin" ]] || { echo "uninstall-relay: macOS only" >&2; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "uninstall-relay: run as yourself, not with sudo" >&2; exit 1; }

for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE="$HERE/compose.yaml"
PROFILE="things-relay"
PUBLIC_PORT="${RELAY_PUBLIC_PORT:-27481}"
UID_NUM="$(id -u)"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
TAILSCALE="$(command -v tailscale || true)"
if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
export TAILSCALE_BE_CLI=1

# Funnel: "add off to the end of the command you used to turn it on"; the
# target is optional and the flags are required
# (https://tailscale.com/docs/reference/tailscale-cli/funnel). The installer
# turns it on with --https=443, which is also what Tailscale itself prints.
if [[ -n "$TAILSCALE" ]] && "$TAILSCALE" funnel status 2>/dev/null | grep -q "127.0.0.1:$PUBLIC_PORT"; then
  answer=""
  if [[ "$DRY_RUN" != "1" && -t 0 ]]; then read -r -p "Turn off Tailscale Funnel for the relay? [y/N] " answer; fi
  if [[ "$answer" =~ ^([yY]|[yY][eE][sS])$ ]]; then
    run "$TAILSCALE" funnel --https=443 off || {
      echo "uninstall-relay: that did not turn Funnel off; '$TAILSCALE funnel reset' clears all of this Mac's Funnel settings" >&2
    }
  else
    echo "Funnel left on. It forwards to nothing once the relay stops; turn it off with: $TAILSCALE funnel --https=443 off" >&2
  fi
fi

# things-mcp first, so it stops dialing a relay that is going away.
if launchctl print "gui/$UID_NUM/com.thingsmcp.relay" >/dev/null 2>&1; then
  run launchctl bootout "gui/$UID_NUM/com.thingsmcp.relay"
fi
run rm -f "$HOME/Library/LaunchAgents/com.thingsmcp.relay.plist"

# Remove the container while the VM still runs.
if [[ -n "$COLIMA" && -n "$DOCKER" ]] && "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  DOCKER_HOST="$("$COLIMA" status "$PROFILE" --json | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p')"
  export DOCKER_HOST
  if "$DOCKER" compose version >/dev/null 2>&1; then
    COMPOSE_CMD=("$DOCKER" compose)
  else
    COMPOSE_CMD=("$(command -v docker-compose || echo docker-compose)")
  fi
  if [[ "$PURGE" == "1" ]]; then
    run "${COMPOSE_CMD[@]}" -f "$COMPOSE" down --volumes --rmi all
    if "$DOCKER" volume inspect things-relay-credentials >/dev/null 2>&1; then
      run "$DOCKER" volume rm things-relay-credentials
    fi
  else
    run "${COMPOSE_CMD[@]}" -f "$COMPOSE" down
  fi
elif [[ "$PURGE" != "1" ]]; then
  echo "uninstall-relay: the $PROFILE VM is not running, so the container is already stopped" >&2
fi

# Boot the watchdog out first, so it does not start the VM again, then stop the VM.
if launchctl print "gui/$UID_NUM/com.thingsmcp.colima" >/dev/null 2>&1; then
  run launchctl bootout "gui/$UID_NUM/com.thingsmcp.colima"
fi
run rm -f "$HOME/Library/LaunchAgents/com.thingsmcp.colima.plist"
if [[ -n "$COLIMA" ]]; then
  if [[ "$PURGE" == "1" ]] && "$COLIMA" list 2>/dev/null | awk 'NR > 1 {print $1}' | grep -qx "$PROFILE"; then
    # The VM's disk holds the image and volumes, so this removes them even
    # when the VM was not running above.
    run "$COLIMA" delete "$PROFILE" --force --data
  elif "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
    run "$COLIMA" stop "$PROFILE"
  fi
fi

if [[ "$PURGE" == "1" ]]; then
  run rm -f "$HERE/relay.env"
  if security find-generic-password -s com.thingsmcp -a relay-agent-token >/dev/null 2>&1; then
    run security delete-generic-password -s com.thingsmcp -a relay-agent-token
  fi
fi

echo "Relay removed." >&2
