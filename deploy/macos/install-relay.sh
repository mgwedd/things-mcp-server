#!/usr/bin/env bash
# Install the Things relay on this Mac, with no Linux host (DECISIONS.md D-016).
#
# Run it as yourself (not with sudo) from a built checkout:
#
#   npm ci && npm run build
#   deploy/macos/install-relay.sh                 # public URL read from Tailscale
#   deploy/macos/install-relay.sh --public-url https://your-mac.tailnet.ts.net
#   deploy/macos/install-relay.sh --rotate-token  # also replace the agent token
#
# What it does, asking for your password through sudo where it must:
#   1. creates _thingsrelay, a hidden user with no shell, no home and no
#      access to your files, Keychain or Things;
#   2. installs the relay code and its runtime dependencies (no install
#      scripts) in /usr/local/lib/things-relay, owned by root, with a copy of
#      node if yours lives in your home folder (nvm and the like);
#   3. makes owner-only state and credential directories for _thingsrelay
#      under /Library/Application Support/things-relay;
#   4. creates the agent token in your Keychain if there is none, and asks
#      you for the owner passphrase if no hash is stored yet; the relay gets
#      only their hashes;
#   5. installs the relay as a LaunchDaemon (as _thingsrelay, loopback only)
#      and things-mcp as a LaunchAgent that dials it on loopback;
#   6. checks that the relay answers on loopback.
#
# It does NOT turn on Tailscale Funnel. Nothing is reachable from the internet
# until you run the funnel command it prints at the end.
#
# DRY_RUN=1 prints every command that would change the system instead of
# running it. Read-only checks still run.

set -euo pipefail

RELAY_USER="_thingsrelay"
RELAY_LIB="/usr/local/lib/things-relay"
RELAY_SUPPORT="/Library/Application Support/things-relay"
RELAY_STATE="$RELAY_SUPPORT/state"
RELAY_CREDS="$RELAY_SUPPORT/credentials"
RELAY_LOGS="/Library/Logs/things-relay"
DAEMON_LABEL="com.thingsmcp.relay-server"
DAEMON_PLIST="/Library/LaunchDaemons/$DAEMON_LABEL.plist"
AGENT_LABEL="com.thingsmcp.relay"
PUBLIC_PORT=8787
KEYCHAIN_SERVICE="com.thingsmcp"
KEYCHAIN_ACCOUNT="relay-agent-token"

DRY_RUN="${DRY_RUN:-0}"
PUBLIC_URL=""
ROTATE_TOKEN=0

die() { printf 'install-relay: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }

# Commands that change the system go through run(); read-only ones do not.
run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s\n' "$*" >&2
  else
    "$@"
  fi
}

# Write stdin to a root-installed file with an owner and mode, via sudo.
install_from_stdin() { # owner group mode path
  local tmp
  tmp="$(mktemp)"
  cat >"$tmp"
  run sudo install -o "$1" -g "$2" -m "$3" "$tmp" "$4"
  rm -f "$tmp"
}

usage() {
  sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url) [[ $# -ge 2 ]] || die "--public-url needs a value"; PUBLIC_URL="$2"; shift 2 ;;
    --rotate-token) ROTATE_TOKEN=1; shift ;;
    -h|--help) usage 0 ;;
    *) printf 'install-relay: unknown argument %s\n' "$1" >&2; usage 2 ;;
  esac
done

# ---------------------------------------------------------------- checks

[[ "$(uname -s)" == "Darwin" ]] || die "this installs the Mac-only relay; on Linux use deploy/things-relay.service"
[[ "$(id -u)" != "0" ]] || die "run this as yourself, not with sudo: the agent token goes in your own Keychain"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
[[ -f "$REPO/dist/relay/cli.js" && -f "$REPO/dist/index.js" ]] || die "build first: (cd $REPO && npm ci && npm run build)"
[[ -f "$REPO/package-lock.json" ]] || die "missing package-lock.json in $REPO"

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || die "node not found on PATH"
NODE="$(cd "$(dirname "$NODE")" && pwd -P)/$(basename "$NODE")"
NODE_REAL="$("$NODE" -p 'process.execPath')"
# _thingsrelay cannot read your home folder. If node lives there (nvm, fnm,
# asdf), the installer copies that one binary next to the relay code.
RELAY_NODE="$NODE"
case "$NODE$NODE_REAL" in
  *"$HOME"/*) RELAY_NODE="$RELAY_LIB/bin/node" ;;
esac
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" -ge 20 ]] || die "Node 20 or later is needed (found $NODE_MAJOR)"
NPM="$(dirname "$NODE")/npm"
[[ -x "$NPM" ]] || NPM="$(command -v npm || true)"
[[ -n "$NPM" ]] || die "npm not found next to $NODE or on PATH"

TAILSCALE="$(command -v tailscale || true)"
if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi

if [[ -z "$PUBLIC_URL" ]]; then
  [[ -n "$TAILSCALE" ]] || die "Tailscale CLI not found; pass --public-url https://<this-mac>.<tailnet>.ts.net"
  DNS_NAME="$("$TAILSCALE" status --json | "$NODE" -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      const name = (JSON.parse(s).Self || {}).DNSName || "";
      process.stdout.write(name.replace(/\.$/, ""));
    });')"
  [[ -n "$DNS_NAME" ]] || die "Tailscale did not report this Mac's DNS name; is MagicDNS on? Or pass --public-url"
  PUBLIC_URL="https://$DNS_NAME"
fi
[[ "$PUBLIC_URL" =~ ^https://[A-Za-z0-9.-]+$ ]] || die "public URL must be a bare https origin, like https://your-mac.tailnet.ts.net (got $PUBLIC_URL)"
PUBLIC_HOST="${PUBLIC_URL#https://}"

say "public URL: $PUBLIC_URL"
say "node: $NODE (v$NODE_MAJOR); the relay will run $RELAY_NODE"

# ------------------------------------------------------- 1. relay user

if dscl . -read "/Users/$RELAY_USER" >/dev/null 2>&1; then
  say "user $RELAY_USER exists"
else
  # Hidden system IDs live below 500. Take the first one free as both a user
  # and a group ID, starting high to stay clear of Apple's own.
  used_ids="$( { dscl . -list /Users UniqueID; dscl . -list /Groups PrimaryGroupID; } | awk '{print $2}' | sort -n | uniq)"
  RELAY_ID=""
  for id in $(seq 499 -1 400); do
    if ! grep -qx "$id" <<<"$used_ids"; then RELAY_ID="$id"; break; fi
  done
  [[ -n "$RELAY_ID" ]] || die "no free user and group ID between 400 and 499"
  say "creating hidden user and group $RELAY_USER with ID $RELAY_ID"
  run sudo dscl . -create "/Groups/$RELAY_USER"
  run sudo dscl . -create "/Groups/$RELAY_USER" PrimaryGroupID "$RELAY_ID"
  run sudo dscl . -create "/Groups/$RELAY_USER" RealName "Things relay"
  run sudo dscl . -create "/Groups/$RELAY_USER" Password '*'
  run sudo dscl . -create "/Users/$RELAY_USER"
  run sudo dscl . -create "/Users/$RELAY_USER" UniqueID "$RELAY_ID"
  run sudo dscl . -create "/Users/$RELAY_USER" PrimaryGroupID "$RELAY_ID"
  run sudo dscl . -create "/Users/$RELAY_USER" RealName "Things relay"
  run sudo dscl . -create "/Users/$RELAY_USER" UserShell /usr/bin/false
  run sudo dscl . -create "/Users/$RELAY_USER" NFSHomeDirectory /var/empty
  run sudo dscl . -create "/Users/$RELAY_USER" Password '*'
  run sudo dscl . -create "/Users/$RELAY_USER" IsHidden 1
fi

# --------------------------------------------------------- 2. relay code

# Stop a running relay before its code is replaced.
if sudo launchctl print "system/$DAEMON_LABEL" >/dev/null 2>&1; then
  say "stopping the running relay"
  run sudo launchctl bootout "system/$DAEMON_LABEL"
fi

say "installing relay code in $RELAY_LIB"
# Build the install as yourself in a scratch folder, so npm never runs as
# root, then copy it into place. Runtime dependencies only (the MCP SDK and
# Express), and no install scripts: the relay needs nothing native.
STAGE="$(mktemp -d)"
trap 'rm -rf -- "${STAGE:?}"' EXIT
run mkdir -p "$STAGE/dist"
run cp -R "$REPO/dist/relay" "$STAGE/dist/relay"
run cp "$REPO/package.json" "$REPO/package-lock.json" "$STAGE/"
if [[ "$RELAY_NODE" != "$NODE" ]]; then
  run mkdir -p "$STAGE/bin"
  run cp "$NODE_REAL" "$STAGE/bin/node"
fi
run "$NPM" ci --prefix "$STAGE" --omit=dev --ignore-scripts --no-audit --no-fund
# A fixed path, never a variable, in the delete.
run sudo rm -rf /usr/local/lib/things-relay
run sudo mkdir -p /usr/local/lib
run sudo cp -R "$STAGE" "$RELAY_LIB"
run sudo chown -R root:wheel "$RELAY_LIB"
run sudo chmod -R go-w,a+rX "$RELAY_LIB"
run sudo chmod 755 "$RELAY_LIB"

# ------------------------------------------------ 3. state and credentials

say "making owner-only directories for $RELAY_USER"
run sudo mkdir -p "$RELAY_SUPPORT"
run sudo chown root:wheel "$RELAY_SUPPORT"
run sudo chmod 755 "$RELAY_SUPPORT"
run sudo install -d -o "$RELAY_USER" -g "$RELAY_USER" -m 700 "$RELAY_STATE"
run sudo install -d -o "$RELAY_USER" -g "$RELAY_USER" -m 700 "$RELAY_CREDS"
run sudo install -d -o "$RELAY_USER" -g admin -m 750 "$RELAY_LOGS"

# ------------------------------------------------ 4. token and passphrase

have_cred() { sudo test -s "$RELAY_CREDS/$1"; }

token_in_keychain=0
if security find-generic-password -s "$KEYCHAIN_SERVICE" -a "$KEYCHAIN_ACCOUNT" >/dev/null 2>&1; then
  token_in_keychain=1
fi
if [[ "$ROTATE_TOKEN" == "1" || "$token_in_keychain" == "0" ]] || ! have_cred agent-token-hash; then
  say "creating a new agent token in your Keychain; the relay keeps only its SHA-256"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s %s\n' "$NODE" "$REPO/dist/scripts/relay-token.js" >&2
    TOKEN_HASH="0000000000000000000000000000000000000000000000000000000000000000"
  else
    TOKEN_HASH="$("$NODE" "$REPO/dist/scripts/relay-token.js")"
  fi
  [[ "$TOKEN_HASH" =~ ^[0-9a-f]{64}$ ]] || die "things-relay-token did not print a SHA-256"
  printf '%s\n' "$TOKEN_HASH" | install_from_stdin "$RELAY_USER" "$RELAY_USER" 400 "$RELAY_CREDS/agent-token-hash"
else
  say "agent token already set up (use --rotate-token to replace it)"
fi

if have_cred owner-passphrase-hash; then
  say "owner passphrase already set (delete $RELAY_CREDS/owner-passphrase-hash with sudo and re-run to change it)"
else
  say "choose the passphrase you will type when Claude asks to connect (12 characters or more)"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s %s hash-passphrase\n' "$NODE" "$REPO/dist/relay/cli.js" >&2
    # shellcheck disable=SC2016 # a literal placeholder hash, not an expansion
    PASS_HASH='scrypt$32768$8$1$c2FsdA$aGFzaA'
  else
    PASS_HASH="$("$NODE" "$REPO/dist/relay/cli.js" hash-passphrase)"
  fi
  [[ "$PASS_HASH" == scrypt\$* ]] || die "hash-passphrase did not print a hash"
  printf '%s\n' "$PASS_HASH" | install_from_stdin "$RELAY_USER" "$RELAY_USER" 400 "$RELAY_CREDS/owner-passphrase-hash"
fi

# ------------------------------------------------------- 5. launchd jobs

say "installing the relay LaunchDaemon (runs as $RELAY_USER, loopback only)"
sed -e "s|@NODE@|$RELAY_NODE|g" -e "s|@PUBLIC_URL@|$PUBLIC_URL|g" \
  "$REPO/deploy/macos/$DAEMON_LABEL.plist" | install_from_stdin root wheel 644 "$DAEMON_PLIST"
run sudo launchctl bootstrap system "$DAEMON_PLIST"

say "installing the things-mcp LaunchAgent (dials the relay on loopback)"
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
run mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
agent_xml="$(sed -e "s|@NODE@|$NODE|g" -e "s|@REPO@|$REPO|g" -e "s|@HOME@|$HOME|g" \
  "$REPO/deploy/macos/$AGENT_LABEL.plist")"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$AGENT_PLIST" >&2
else
  printf '%s\n' "$agent_xml" >"$AGENT_PLIST"
  chmod 644 "$AGENT_PLIST"
fi
if launchctl print "gui/$(id -u)/$AGENT_LABEL" >/dev/null 2>&1; then
  run launchctl bootout "gui/$(id -u)/$AGENT_LABEL"
fi
run launchctl bootstrap "gui/$(id -u)" "$AGENT_PLIST"

# ------------------------------------------------------------- 6. check

if [[ "$DRY_RUN" != "1" ]]; then
  say "checking the relay on loopback"
  ok=0
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fsS -o /dev/null -H "Host: $PUBLIC_HOST" "http://127.0.0.1:$PUBLIC_PORT/.well-known/oauth-protected-resource/mcp"; then
      ok=1; break
    fi
    sleep 1
  done
  [[ "$ok" == "1" ]] || die "the relay did not answer; see $RELAY_LOGS/relay.log (sudo cat it)"
fi

cat >&2 <<EOF

The relay is running on this Mac, on loopback only. Nothing is public yet.

To let Claude reach it, turn on Tailscale Funnel for the relay's port:

  ${TAILSCALE:-tailscale} funnel --bg $PUBLIC_PORT

Then check it from outside your tailnet (a phone off Wi-Fi works):

  curl $PUBLIC_URL/.well-known/oauth-protected-resource/mcp

and add a custom connector in Claude with this URL:

  $PUBLIC_URL/mcp

Claude opens a sign-in page on the relay; type your passphrase there.

To turn public access off again:   ${TAILSCALE:-tailscale} funnel --https=443 off
Relay log:                         sudo cat $RELAY_LOGS/relay.log
things-mcp log:                    ~/Library/Logs/things-mcp-relay.log
EOF
