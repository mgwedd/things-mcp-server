#!/usr/bin/env bash
# Remove the Things relay container installed by install-relay.sh
# (DECISIONS.md D-016).
#
#   deploy/macos/uninstall-relay.sh           stop the container and the
#                                             things-mcp LaunchAgent
#   deploy/macos/uninstall-relay.sh --purge   also delete the relay's volumes
#                                             (registered clients, refresh
#                                             tokens, credential hashes), its
#                                             image and relay.env, and the
#                                             agent token in your Keychain
#
# Run it as yourself. It asks before turning off Tailscale Funnel.
# DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PURGE=0
case "${1:-}" in
  "") ;;
  --purge) PURGE=1 ;;
  -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "uninstall-relay: unknown argument $1" >&2; exit 2 ;;
esac

run() {
  if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi
}

[[ "$(uname -s)" == "Darwin" ]] || { echo "uninstall-relay: macOS only" >&2; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "uninstall-relay: run as yourself, not with sudo" >&2; exit 1; }

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE="$HERE/compose.yaml"
DOCKER="$(command -v docker || true)"
if [[ -z "$DOCKER" && -x "$HOME/.orbstack/bin/docker" ]]; then
  DOCKER="$HOME/.orbstack/bin/docker"
fi
TAILSCALE="$(command -v tailscale || true)"
if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi

if [[ -n "$TAILSCALE" ]] && "$TAILSCALE" funnel status 2>/dev/null | grep -q "127.0.0.1:8787"; then
  answer=""
  if [[ "$DRY_RUN" != "1" && -t 0 ]]; then read -r -p "Turn off Tailscale Funnel on port 443? [y/N] " answer; fi
  if [[ "$answer" =~ ^([yY]|[yY][eE][sS])$ ]]; then
    run "$TAILSCALE" funnel --https=443 off
  else
    echo "Funnel left on. It forwards to nothing once the relay stops; turn it off with: $TAILSCALE funnel --https=443 off" >&2
  fi
fi

if launchctl print "gui/$(id -u)/com.thingsmcp.relay" >/dev/null 2>&1; then
  run launchctl bootout "gui/$(id -u)/com.thingsmcp.relay"
fi
run rm -f "$HOME/Library/LaunchAgents/com.thingsmcp.relay.plist"

if [[ -n "$DOCKER" ]] && "$DOCKER" info >/dev/null 2>&1; then
  if [[ "$PURGE" == "1" ]]; then
    run "$DOCKER" compose -f "$COMPOSE" down --volumes --rmi all
    if "$DOCKER" volume inspect things-relay-credentials >/dev/null 2>&1; then
      run "$DOCKER" volume rm things-relay-credentials
    fi
  else
    run "$DOCKER" compose -f "$COMPOSE" down
  fi
else
  echo "uninstall-relay: the container runtime is not running; start it and run this again to remove the container" >&2
fi

if [[ "$PURGE" == "1" ]]; then
  run rm -f "$HERE/relay.env"
  if security find-generic-password -s com.thingsmcp -a relay-agent-token >/dev/null 2>&1; then
    run security delete-generic-password -s com.thingsmcp -a relay-agent-token
  fi
fi

echo "Relay removed." >&2
