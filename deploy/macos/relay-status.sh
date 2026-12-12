#!/usr/bin/env bash
# One look at whether everything the Things relay needs is running:
#
#   deploy/macos/relay-status.sh
#
# It checks the things-relay VM, the LaunchAgent that keeps the VM running,
# the relay container, the things-mcp helper, and that the relay answers on
# 127.0.0.1. It changes nothing, and exits 1 if any part is down, with the
# log to read for that part.

set -uo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

[[ "$(uname -s)" == "Darwin" ]] || { echo "relay-status: macOS only" >&2; exit 1; }

for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH

PROFILE="things-relay"
AGENT_PORT="${RELAY_AGENT_PORT:-23917}"
UID_NUM="$(id -u)"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
down=0

line() { printf '%-22s %s\n' "$1" "$2"; }
bad() { line "$1" "$2"; down=1; }

agent_state() {
  launchctl print "gui/$UID_NUM/$1" 2>/dev/null | awk -F' = ' '/^\tstate = /{print $2; exit}'
}

if launchctl print "gui/$UID_NUM/com.thingsmcp.colima" >/dev/null 2>&1; then
  line "VM watchdog" "loaded"
else
  bad "VM watchdog" "not loaded; run deploy/macos/install-relay.sh"
fi

vm_up=0
if [[ -n "$COLIMA" ]] && "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  vm_up=1
  line "VM $PROFILE" "running"
else
  bad "VM $PROFILE" "stopped; the watchdog restarts it within a minute. Why: ~/Library/Logs/things-relay-colima.log"
fi

if [[ "$vm_up" == "1" && -n "$DOCKER" ]]; then
  DOCKER_HOST="$("$COLIMA" status "$PROFILE" --json | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p')"
  export DOCKER_HOST
  state="$("$DOCKER" inspect -f '{{.State.Status}} since {{.State.StartedAt}}, {{.RestartCount}} restarts' \
    things-relay-relay-1 2>/dev/null || true)"
  if [[ "$state" == running* ]]; then
    line "relay container" "$state"
  else
    bad "relay container" "${state:-not found}; log: deploy/macos/relay-logs.sh --tail 50"
  fi
else
  bad "relay container" "unknown while the VM is stopped"
fi

helper="$(agent_state com.thingsmcp.relay)"
if [[ "$helper" == "running" ]]; then
  line "things-mcp helper" "running"
else
  bad "things-mcp helper" "${helper:-not loaded}; log: ~/Library/Logs/things-mcp-relay.log"
fi

# The agent port refuses a request with no token: a 401 means the relay is up.
code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:$AGENT_PORT/agent/poll?wait=0" || true)"
if [[ "$code" == "401" ]]; then
  line "relay on 127.0.0.1" "answering"
else
  bad "relay on 127.0.0.1" "no answer on port $AGENT_PORT (got ${code:-nothing})"
fi

tailscale_bin="$(command -v tailscale || true)"
if [[ -z "$tailscale_bin" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  tailscale_bin=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
if [[ -n "$tailscale_bin" ]] && TAILSCALE_BE_CLI=1 "$tailscale_bin" funnel status 2>/dev/null | grep -q "Funnel on"; then
  line "Tailscale Funnel" "on"
else
  bad "Tailscale Funnel" "off or unknown; see: tailscale funnel status"
fi

exit "$down"
