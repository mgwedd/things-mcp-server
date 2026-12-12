#!/usr/bin/env bash
# Pick up a new version of this checkout in the running things-mcp agent, the
# LaunchAgent com.thingsmcp.relay that dials the relay. Run it after a git pull,
# as yourself:
#
#   deploy/macos/update-agent.sh
#
# It installs the locked dependencies (npm ci), builds, and restarts the agent
# so it runs the new dist/. It touches nothing else: not the relay, its VM or
# any token. When the relay is mac-mcp-relay's gateway, that repo's
# deploy/macos/update.sh runs this for you; don't run install-relay.sh again
# there, except to roll back.
#
# NPM, LAUNCHCTL and LAUNCHD_WAIT_SECS exist so the tests can use stand-ins.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
# shellcheck source=deploy/macos/launchd.sh
source "$HERE/launchd.sh"

NPM="${NPM:-npm}"
LABEL="com.thingsmcp.relay"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

die() { printf 'update-agent: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }

[[ "$(uname -s)" == "Darwin" ]] || die "macOS only"
[[ "$(id -u)" != "0" ]] || die "run as yourself, not with sudo"
[[ -f "$PLIST" ]] || die "the agent is not installed here (no $PLIST); install it first"

TARGET="gui/$(id -u)/$LABEL"

say "installing the locked dependencies and building"
(cd "$REPO" && "$NPM" ci && "$NPM" run build) || die "the build failed; the running agent was left as it was"

if launch_agent_loaded "$TARGET"; then
  say "restarting $LABEL on the new build"
  "$LAUNCHCTL" kickstart -k "$TARGET" >/dev/null || die "launchctl kickstart failed; see: launchctl print $TARGET"
else
  say "loading $LABEL"
  reload_launch_agent "gui/$(id -u)" "$LABEL" "$PLIST" || die "could not load $LABEL"
fi

for ((i = 0; i < LAUNCHD_WAIT_TRIES; i++)); do
  if "$LAUNCHCTL" print "$TARGET" 2>/dev/null | grep -q 'state = running'; then
    say "$LABEL is running the new build"
    exit 0
  fi
  sleep "$LAUNCHD_WAIT_SECS"
done
die "$LABEL did not start; its log: ~/Library/Logs/things-mcp-relay.log (launchctl print $TARGET)"
