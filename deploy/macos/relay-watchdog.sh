#!/usr/bin/env bash
# Keeps the relay's Colima VM running. The com.thingsmcp.colima LaunchAgent
# runs this at login and then every minute, and again after the Mac wakes.
#
# If the things-relay VM is running it exits at once and writes nothing. If
# the VM has stopped, it writes the time and the last lines of Lima's logs
# for that VM to its own log: ha.stderr.log (the host side) and the serial
# console (the VM's Linux, where an out-of-memory kill or a kernel panic
# shows). That record goes to ~/Library/Logs/things-relay-colima.log. Then
# it starts the VM again, and the relay container inside comes back by
# itself (restart: unless-stopped).
#
# It only restarts a VM that install-relay.sh created. With no things-relay
# profile it does nothing, because a bare "colima start" would create a new
# VM with Colima's defaults, which share your home folder into it.
#
# COLIMA and COLIMA_HOME exist so the tests can use a stand-in colima.

set -uo pipefail

PROFILE="things-relay"
COLIMA="${COLIMA:-colima}"
COLIMA_HOME="${COLIMA_HOME:-$HOME/.colima}"
LIMA_DIR="$COLIMA_HOME/_lima/colima-$PROFILE"

stamp() { date '+%Y-%m-%d %H:%M:%S %z'; }

if "$COLIMA" status "$PROFILE" >/dev/null 2>&1; then
  exit 0
fi

if [[ ! -f "$COLIMA_HOME/$PROFILE/colima.yaml" ]]; then
  printf '%s relay VM %s does not exist; run deploy/macos/install-relay.sh to create it\n' "$(stamp)" "$PROFILE"
  exit 0
fi

printf '%s relay VM %s is not running; starting it\n' "$(stamp)" "$PROFILE"
for log in "$LIMA_DIR/ha.stderr.log" "$LIMA_DIR/serialv.log" "$LIMA_DIR/serial.log"; do
  [[ -f "$log" ]] || continue
  printf '%s last lines of %s:\n' "$(stamp)" "$log"
  tail -n 15 "$log" | sed 's/^/    /'
done

# --activate=false keeps your Docker context as it was, as the installer does.
if "$COLIMA" start "$PROFILE" --activate=false; then
  printf '%s relay VM %s started\n' "$(stamp)" "$PROFILE"
else
  rc=$?
  printf '%s could not start relay VM %s (colima exited %s); trying again in a minute\n' "$(stamp)" "$PROFILE" "$rc"
  exit "$rc"
fi
