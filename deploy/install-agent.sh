#!/bin/sh
# Install (or reinstall) the Mac LaunchAgent for relay mode.
#   usage: deploy/install-agent.sh http://<relay-tailnet-ip>:8788
# Run from the built checkout, under the Node 22 you want it pinned to.
set -eu

relay_url=${1:?usage: install-agent.sh http://<relay-tailnet-ip>:8788}
repo=$(cd "$(dirname "$0")/.." && pwd)
node=$(command -v node)
label=com.thingsmcp.relay
dest=$HOME/Library/LaunchAgents/$label.plist

case $("$node" -p 'process.versions.node.split(".")[0]') in
  22) ;;
  *) echo "node must be v22 (see .nvmrc); got $("$node" -v) at $node" >&2; exit 1 ;;
esac
[ -f "$repo/dist/index.js" ] || { echo "run 'make build' first" >&2; exit 1; }
"$node" -e "new (require('better-sqlite3'))(':memory:')" 2>/dev/null ||
  { echo "better-sqlite3 not built for this node; run 'npm rebuild better-sqlite3'" >&2; exit 1; }

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
sed -e "s|/Users/YOU/.nvm/versions/node/v22.22.0/bin/node|$node|" \
    -e "s|/Users/YOU/dev/things-mcp-server|$repo|g" \
    -e "s|/Users/YOU|$HOME|g" \
    -e "s|http://100.64.0.10:8788|$relay_url|" \
    "$repo/deploy/$label.plist" > "$dest"
plutil -lint "$dest" >/dev/null

launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$dest"
echo "installed $dest (node $("$node" -v), relay $relay_url)"
echo "logs: $HOME/Library/Logs/things-mcp-relay.log"
