#!/usr/bin/env bash
# Remove the Mac-only relay installed by install-relay.sh (DECISIONS.md D-016).
#
#   deploy/macos/uninstall-relay.sh           stop both jobs and remove the code
#   deploy/macos/uninstall-relay.sh --purge   also delete registered clients,
#                                             refresh tokens, credential hashes,
#                                             logs and the _thingsrelay user
#
# Run it as yourself; it asks for your password through sudo. It does not
# touch Tailscale Funnel or your Keychain; it prints how to do both.
# DRY_RUN=1 prints the commands instead of running them.

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"
PURGE=0
case "${1:-}" in
  "") ;;
  --purge) PURGE=1 ;;
  -h|--help) sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "uninstall-relay: unknown argument $1" >&2; exit 2 ;;
esac

run() {
  if [[ "$DRY_RUN" == "1" ]]; then printf '+ %s\n' "$*" >&2; else "$@"; fi
}

[[ "$(uname -s)" == "Darwin" ]] || { echo "uninstall-relay: macOS only" >&2; exit 1; }
[[ "$(id -u)" != "0" ]] || { echo "uninstall-relay: run as yourself, not with sudo" >&2; exit 1; }

if launchctl print "gui/$(id -u)/com.thingsmcp.relay" >/dev/null 2>&1; then
  run launchctl bootout "gui/$(id -u)/com.thingsmcp.relay"
fi
run rm -f "$HOME/Library/LaunchAgents/com.thingsmcp.relay.plist"

if sudo launchctl print system/com.thingsmcp.relay-server >/dev/null 2>&1; then
  run sudo launchctl bootout system/com.thingsmcp.relay-server
fi
run sudo rm -f /Library/LaunchDaemons/com.thingsmcp.relay-server.plist
# Fixed paths, never variables, in every delete.
run sudo rm -rf /usr/local/lib/things-relay

if [[ "$PURGE" == "1" ]]; then
  run sudo rm -rf "/Library/Application Support/things-relay"
  run sudo rm -rf /Library/Logs/things-relay
  if dscl . -read /Users/_thingsrelay >/dev/null 2>&1; then
    run sudo dscl . -delete /Users/_thingsrelay
  fi
  if dscl . -read /Groups/_thingsrelay >/dev/null 2>&1; then
    run sudo dscl . -delete /Groups/_thingsrelay
  fi
fi

cat >&2 <<'MSG'
Relay removed. Two things are left for you:

  Turn off public access, if you turned it on:   tailscale funnel --https=443 off
  Delete the agent token from your Keychain:     security delete-generic-password -s com.thingsmcp -a relay-agent-token
MSG
