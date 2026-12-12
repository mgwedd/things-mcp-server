#!/usr/bin/env bash
# Install the Things relay on this Mac, in a hardened container inside a
# small Colima VM (DECISIONS.md D-016). No Linux host needed.
#
# Before you run it:
#   - Homebrew is installed (https://brew.sh); the script offers to install
#     Colima, the Docker CLI and Compose with it if they are missing;
#   - Tailscale is installed and signed in, with MagicDNS and HTTPS on
#     (docs/remote-access.md has the steps);
#   - this checkout is built: npm ci && npm run build
#
# Then, as yourself (not with sudo):
#
#   deploy/macos/install-relay.sh
#   deploy/macos/install-relay.sh --public-url https://your-mac.tailnet.ts.net
#   deploy/macos/install-relay.sh --rotate-token       # replace the agent token
#   deploy/macos/install-relay.sh --change-passphrase  # choose a new passphrase
#   deploy/macos/install-relay.sh --no-ip-allowlist    # accept any client address
#
# What it does:
#   1. starts a Colima VM just for the relay (profile things-relay: 1 CPU,
#      512 MiB of memory, 10 GiB of disk, no folders from your Mac shared into
#      it, your Docker context left as it was), and a LaunchAgent that starts
#      it again at login;
#   2. builds the relay image from this checkout (no install scripts run);
#   3. creates the agent token in your Keychain if there is none, and asks
#      for the owner passphrase if none is set; the container gets only their
#      hashes, on a named volume it mounts read-only;
#   4. starts the container: non-root, read-only, every capability dropped,
#      no new privileges, no folders from your Mac, ports on 127.0.0.1 only,
#      restarted unless you stop it;
#   5. installs things-mcp as a LaunchAgent that dials the container on
#      127.0.0.1, starting at login and restarted if it stops;
#   6. checks both sides answer, then asks before turning on Tailscale Funnel
#      and before changing how your Mac sleeps. Each question defaults to no.
#
# By default the relay's machine-facing routes accept only Anthropic's
# published outbound addresses. Your browser's sign-in pages stay open from
# anywhere, guarded by the passphrase and its lockout.
#
# DRY_RUN=1 prints every command that would change something instead of
# running it, and answers no to every question. Read-only checks still run.

set -euo pipefail

# Host ports (127.0.0.1 only), unusual on purpose so they rarely clash. Override
# with RELAY_PUBLIC_PORT / RELAY_AGENT_PORT in the environment. The relay
# listens on 8787 and 8788 inside its container; those never touch the Mac.
PUBLIC_PORT="${RELAY_PUBLIC_PORT:-27481}"
AGENT_PORT="${RELAY_AGENT_PORT:-23917}"
export RELAY_PUBLIC_PORT="$PUBLIC_PORT" RELAY_AGENT_PORT="$AGENT_PORT"
AGENT_LABEL="com.thingsmcp.relay"
KEYCHAIN_SERVICE="com.thingsmcp"
KEYCHAIN_ACCOUNT="relay-agent-token"
IMAGE="things-relay:local"
CRED_VOLUME="things-relay-credentials"
CRED_DIR="/var/lib/things-relay/credentials"
COLIMA_PROFILE="things-relay"
COLIMA_LABEL="com.thingsmcp.colima"
# The relay needs about 30 MiB; the VM's own Linux and Docker need the rest.
# Colima's defaults are 2 CPUs, 2 GiB and 100 GiB.
VM_CPUS=1
VM_MEMORY=0.5
VM_DISK=10
# Anthropic's outbound ranges for MCP tool calls, from
# https://platform.claude.com/docs/en/api/ip-addresses
ANTHROPIC_CLIENTS="160.79.104.0/21,153.61.208.0/20"

DRY_RUN="${DRY_RUN:-0}"
PUBLIC_URL=""
ROTATE_TOKEN=0
CHANGE_PASSPHRASE=0
ALLOWED_CLIENTS="$ANTHROPIC_CLIENTS"

die() { printf 'install-relay: %s\n' "$*" >&2; exit 1; }
say() { printf '==> %s\n' "$*" >&2; }

# Commands that change something go through run(); read-only ones do not.
run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s\n' "$*" >&2
  else
    "$@"
  fi
}

# Ask a yes or no question; anything but y or yes is no.
ask() {
  local answer=""
  if [[ "$DRY_RUN" == "1" || ! -t 0 ]]; then
    printf '%s [y/N] n (not asked)\n' "$1" >&2
    return 1
  fi
  read -r -p "$1 [y/N] " answer
  [[ "$answer" =~ ^([yY]|[yY][eE][sS])$ ]]
}

usage() {
  sed -n '2,43p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --public-url) [[ $# -ge 2 ]] || die "--public-url needs a value"; PUBLIC_URL="$2"; shift 2 ;;
    --rotate-token) ROTATE_TOKEN=1; shift ;;
    --change-passphrase) CHANGE_PASSPHRASE=1; shift ;;
    --no-ip-allowlist) ALLOWED_CLIENTS=""; shift ;;
    -h|--help) usage 0 ;;
    *) printf 'install-relay: unknown argument %s\n' "$1" >&2; usage 2 ;;
  esac
done

# ---------------------------------------------------------------- checks

[[ "$(uname -s)" == "Darwin" ]] || die "this installs the relay on a Mac; on Linux use deploy/things-relay.service"
[[ "$(id -u)" != "0" ]] || die "run this as yourself, not with sudo: the agent token goes in your own Keychain"

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HERE="$REPO/deploy/macos"
COMPOSE="$HERE/compose.yaml"
# shellcheck source=deploy/macos/launchd.sh
source "$HERE/launchd.sh"
for f in dist/index.js dist/relay/cli.js dist/scripts/relay-token.js package-lock.json; do
  [[ -f "$REPO/$f" ]] || die "build first: (cd $REPO && npm ci && npm run build)"
done

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || die "node not found on PATH"
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[[ "$NODE_MAJOR" -ge 20 ]] || die "Node 20 or later is needed (found $NODE_MAJOR)"

# ------------------------------------------------------- 1. Colima VM

# launchd starts agents with a bare PATH; Homebrew lives in one of these.
for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH
# The VM's LaunchAgent gets a fixed PATH that finds colima and limactl.
AGENT_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

need=()
command -v colima >/dev/null 2>&1 || need+=(colima)
command -v docker >/dev/null 2>&1 || need+=(docker)
if ! docker compose version >/dev/null 2>&1 && ! command -v docker-compose >/dev/null 2>&1; then
  need+=(docker-compose)
fi
if [[ ${#need[@]} -gt 0 ]]; then
  command -v brew >/dev/null 2>&1 || die "missing: ${need[*]}. Install Homebrew (https://brew.sh), then run this again"
  printf '\nThe relay runs in a small Linux VM from Colima. Missing: %s\n' "${need[*]}" >&2
  if ask "Install them with Homebrew now (brew install ${need[*]})?"; then
    run brew install "${need[@]}"
  else
    die "install them with: brew install ${need[*]}"
  fi
fi
COLIMA="$(command -v colima || echo colima)"
DOCKER="$(command -v docker || echo docker)"

# Apple silicon on macOS 13 or later uses Apple's own virtualization
# (vz); anything else gets Colima's default.
VM_TYPE=()
macos_major="$(sw_vers -productVersion 2>/dev/null | cut -d. -f1)"
if [[ "$(uname -m)" == "arm64" && "${macos_major:-0}" -ge 13 ]]; then
  VM_TYPE=(--vm-type vz)
fi

if "$COLIMA" status "$COLIMA_PROFILE" >/dev/null 2>&1; then
  say "Colima VM $COLIMA_PROFILE is running"
else
  say "starting Colima VM $COLIMA_PROFILE (the first start downloads a Linux image; a few minutes)"
  # --mount none: Colima shares your home folder into the VM, writable, by
  # default. The relay needs none of it, so nothing is shared.
  # --activate=false: leave your current Docker context alone; this script
  # talks to the VM's own socket.
  run "$COLIMA" start "$COLIMA_PROFILE" --cpus "$VM_CPUS" --memory "$VM_MEMORY" \
    --disk "$VM_DISK" ${VM_TYPE[@]+"${VM_TYPE[@]}"} --mount none --activate=false
fi

say "installing the LaunchAgent that keeps the VM running"
COLIMA_PLIST="$HOME/Library/LaunchAgents/$COLIMA_LABEL.plist"
run mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
colima_xml="$(sed -e "s|@WATCHDOG@|$HERE/relay-watchdog.sh|g" -e "s|@PATH@|$AGENT_PATH|g" -e "s|@HOME@|$HOME|g" \
  "$HERE/$COLIMA_LABEL.plist")"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$COLIMA_PLIST" >&2
  printf '+ reload LaunchAgent %s from %s\n' "$COLIMA_LABEL" "$COLIMA_PLIST" >&2
else
  printf '%s\n' "$colima_xml" >"$COLIMA_PLIST"
  chmod 644 "$COLIMA_PLIST"
  # The agent only watches the VM, so reloading it leaves a running VM alone.
  # Replacing the older agent, which ran colima in the foreground, can stop
  # the VM; the new one starts it again at once, so wait for that.
  reload_launch_agent "gui/$(id -u)" "$COLIMA_LABEL" "$COLIMA_PLIST" \
    || die "could not load the LaunchAgent that keeps the VM running"
  up=0
  for _ in $(seq 1 90); do
    if "$COLIMA" status "$COLIMA_PROFILE" >/dev/null 2>&1; then up=1; break; fi
    sleep 2
  done
  [[ "$up" == "1" ]] || die "the $COLIMA_PROFILE VM is not running; see ~/Library/Logs/things-relay-colima.log"
fi

if [[ "$DRY_RUN" == "1" ]] && ! "$COLIMA" status "$COLIMA_PROFILE" >/dev/null 2>&1; then
  DOCKER_HOST="unix://$HOME/.colima/$COLIMA_PROFILE/docker.sock"
else
  DOCKER_HOST="$("$COLIMA" status "$COLIMA_PROFILE" --json | "$NODE" -e '
    let s = ""; process.stdin.on("data", (c) => (s += c)).on("end", () => {
      process.stdout.write(JSON.parse(s).docker_socket || "");
    });')"
fi
[[ "$DOCKER_HOST" == unix://* ]] || die "Colima did not report a Docker socket for $COLIMA_PROFILE; see: $COLIMA status $COLIMA_PROFILE"
export DOCKER_HOST
[[ "$DRY_RUN" == "1" ]] || "$DOCKER" info >/dev/null 2>&1 || die "Docker in the $COLIMA_PROFILE VM did not answer on $DOCKER_HOST"

# Prefer the compose plugin; Homebrew's docker-compose also works on its own.
if "$DOCKER" compose version >/dev/null 2>&1; then
  COMPOSE_CMD=("$DOCKER" compose)
else
  COMPOSE_CMD=("$(command -v docker-compose || echo docker-compose)")
fi


TAILSCALE="$(command -v tailscale || true)"
if [[ -z "$TAILSCALE" && -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]]; then
  TAILSCALE=/Applications/Tailscale.app/Contents/MacOS/Tailscale
fi
# Run from a script, the app's own binary may open its window instead of
# acting as the CLI unless this is set (https://tailscale.com/kb/1080/cli).
export TAILSCALE_BE_CLI=1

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
say "container runtime: Colima VM $COLIMA_PROFILE ($DOCKER_HOST)"
if [[ -n "$ALLOWED_CLIENTS" ]]; then
  say "client allowlist: Anthropic's outbound addresses ($ALLOWED_CLIENTS)"
else
  say "client allowlist: off (--no-ip-allowlist)"
fi

# ------------------------------------------------------- 2. image

say "writing $HERE/relay.env"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$HERE/relay.env" >&2
else
  (
    umask 077
    printf 'THINGS_RELAY_PUBLIC_URL=%s\nTHINGS_RELAY_ALLOWED_CLIENTS=%s\n' "$PUBLIC_URL" "$ALLOWED_CLIENTS" >"$HERE/relay.env"
  )
  chmod 600 "$HERE/relay.env"
fi

say "building the relay image (a minute or two the first time)"
run "${COMPOSE_CMD[@]}" -f "$COMPOSE" build

# ------------------------------------------------ 3. token and passphrase

run "$DOCKER" volume create "$CRED_VOLUME"

# One-shot containers read and write the credential volume. They get no
# network, no capabilities and a read-only root, like the relay itself.
oneshot() {
  "$DOCKER" run --rm -i --network none --cap-drop ALL --security-opt no-new-privileges \
    --read-only --user node -v "$CRED_VOLUME:$CRED_DIR" --entrypoint /bin/sh "$IMAGE" -c "$@"
}
have_cred() {
  [[ "$DRY_RUN" == "1" ]] && return 1
  # shellcheck disable=SC2016 # $1 expands in the container's shell
  oneshot 'test -s "'"$CRED_DIR"'/$1"' sh "$1" </dev/null
}
put_cred() { # name; the value comes on stdin
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ write %s into volume %s (mode 400)\n' "$1" "$CRED_VOLUME" >&2
    cat >/dev/null
    return
  fi
  # shellcheck disable=SC2016 # $1 and $f expand in the container's shell
  oneshot 'umask 077; f="'"$CRED_DIR"'/$1"; cat >"$f.new" && chmod 400 "$f.new" && mv -f "$f.new" "$f"' sh "$1"
}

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
  printf '%s\n' "$TOKEN_HASH" | put_cred agent-token-hash
else
  say "agent token already set up (use --rotate-token to replace it)"
fi

if [[ "$CHANGE_PASSPHRASE" == "1" ]] || ! have_cred owner-passphrase-hash; then
  say "choose the passphrase you will type when Claude asks to connect (12 characters or more)"
  if [[ "$DRY_RUN" == "1" ]]; then
    printf '+ %s %s hash-passphrase\n' "$NODE" "$REPO/dist/relay/cli.js" >&2
    # shellcheck disable=SC2016 # a literal placeholder hash, not an expansion
    PASS_HASH='scrypt$32768$8$1$c2FsdA$aGFzaA'
  else
    PASS_HASH="$("$NODE" "$REPO/dist/relay/cli.js" hash-passphrase)"
  fi
  [[ "$PASS_HASH" == scrypt\$* ]] || die "hash-passphrase did not print a hash"
  printf '%s\n' "$PASS_HASH" | put_cred owner-passphrase-hash
else
  say "owner passphrase already set (use --change-passphrase to choose a new one)"
fi

# ------------------------------------------------------- 4. container

say "starting the relay container"
run "${COMPOSE_CMD[@]}" -f "$COMPOSE" up -d --force-recreate

# ------------------------------------------------------- 5. LaunchAgent

say "installing the things-mcp LaunchAgent (dials the container on 127.0.0.1)"
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
agent_xml="$(sed -e "s|@NODE@|$NODE|g" -e "s|@REPO@|$REPO|g" -e "s|@HOME@|$HOME|g" -e "s|@AGENT_PORT@|$AGENT_PORT|g" \
  "$HERE/$AGENT_LABEL.plist")"
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ write %s\n' "$AGENT_PLIST" >&2
else
  printf '%s\n' "$agent_xml" >"$AGENT_PLIST"
  chmod 644 "$AGENT_PLIST"
fi
# Replaces a copy that an earlier run loaded, so a changed file takes effect
# and running the installer again works (deploy/macos/launchd.sh).
if [[ "$DRY_RUN" == "1" ]]; then
  printf '+ reload LaunchAgent %s from %s\n' "$AGENT_LABEL" "$AGENT_PLIST" >&2
else
  reload_launch_agent "gui/$(id -u)" "$AGENT_LABEL" "$AGENT_PLIST" \
    || die "could not load the things-mcp LaunchAgent"
fi

# ------------------------------------------------------------- 6. checks

if [[ "$DRY_RUN" != "1" ]]; then
  say "checking the relay on 127.0.0.1"
  ok=0
  for _ in $(seq 1 15); do
    # The agent port refuses a request with no token; the public port answers
    # 200, or 403 when the allowlist is on (this check does not come from
    # Anthropic). Either way, both are up.
    agent="$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$AGENT_PORT/agent/poll?wait=0" || true)"
    public="$(curl -s -o /dev/null -w '%{http_code}' -H "Host: $PUBLIC_HOST" \
      "http://127.0.0.1:$PUBLIC_PORT/.well-known/oauth-protected-resource/mcp" || true)"
    if [[ "$agent" == "401" && ( "$public" == "200" || "$public" == "403" ) ]]; then ok=1; break; fi
    sleep 1
  done
  [[ "$ok" == "1" ]] || die "the relay did not answer; see its log: deploy/macos/relay-logs.sh"
fi

# ------------------------------------------------------ 7. always on

FUNNEL_ON=0
if [[ -n "$TAILSCALE" ]] && "$TAILSCALE" funnel status 2>/dev/null | grep -q "127.0.0.1:$PUBLIC_PORT"; then
  FUNNEL_ON=1
  say "Tailscale Funnel already forwards to the relay"
elif [[ -n "$TAILSCALE" ]]; then
  printf '\nTailscale Funnel makes %s reachable from the internet, so Claude can connect.\n' "$PUBLIC_URL" >&2
  printf '%s\n' "TLS ends on this Mac; Tailscale's servers only pass the encrypted traffic along." >&2
  printf '%s\n' "The first time, Tailscale may print a link to approve Funnel for your tailnet; open it, approve, and the command carries on." >&2
  if ask "Turn on Funnel now?"; then
    run "$TAILSCALE" funnel --bg --https=443 "$PUBLIC_PORT"
    FUNNEL_ON=1
  fi
fi

ac_sleep="$(pmset -g custom 2>/dev/null | awk '/^AC Power/{ac=1} ac && $1=="sleep"{print $2; exit}' || true)"
if [[ -n "$ac_sleep" && "$ac_sleep" != "0" ]]; then
  printf '\nThings only answers while this Mac is awake. On power, it now sleeps after %s minutes idle.\n' "$ac_sleep" >&2
  printf '%s\n' "Keeping it awake on power lets Claude reach Things any time; the screen can still turn off." >&2
  if ask "Keep this Mac awake while it is on power (sudo pmset -c sleep 0)?"; then
    run sudo pmset -c sleep 0
  fi
fi

# ------------------------------------------------------------- summary

printf '\nThe relay is running in a container on this Mac, reachable on 127.0.0.1 only.\n' >&2
if [[ "$FUNNEL_ON" == "1" ]]; then
  cat >&2 <<EOF

Add a custom connector in Claude with this URL:

  $PUBLIC_URL/mcp

Claude opens a sign-in page on the relay; type your passphrase there.
EOF
else
  cat >&2 <<EOF

Nothing is public yet. When you want Claude to reach it:

  ${TAILSCALE:-tailscale} funnel --bg --https=443 $PUBLIC_PORT

then add a custom connector in Claude with the URL $PUBLIC_URL/mcp
EOF
fi
cat >&2 <<EOF

The VM and the relay start again by themselves at login, and the VM is
started again within a minute if it stops.

Funnel status:            ${TAILSCALE:-tailscale} funnel status
Turn public access off:   ${TAILSCALE:-tailscale} funnel --https=443 off
Is it all running:        deploy/macos/relay-status.sh
Relay log:                deploy/macos/relay-logs.sh
things-mcp log:           ~/Library/Logs/things-mcp-relay.log
VM restarts and why:      ~/Library/Logs/things-relay-colima.log
Remove everything:        deploy/macos/uninstall-relay.sh --purge
EOF
