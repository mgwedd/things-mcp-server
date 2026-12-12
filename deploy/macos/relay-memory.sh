#!/usr/bin/env bash
# How much memory the Things relay uses, standing and at its peak:
#
#   deploy/macos/relay-memory.sh            now, and the peaks since each started
#   deploy/macos/relay-memory.sh --build    also rebuild the image and measure it
#
# It reports the VM's memory in use, the relay container's use now and its
# peak since it started, any out-of-memory kills, and with --build the most
# the VM used while the image was rebuilt. --build replaces the image but
# leaves the running container alone; install-relay.sh starts the new one.
# Nothing else is changed. Sizes are MiB.

# The awk programs below run in the VM's shell, so their $ must not expand here.
# shellcheck disable=SC2016
set -uo pipefail

case "${1:-}" in
  -h|--help) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  --build|"") ;;
  *) echo "relay-memory: unknown option $1 (try --help)" >&2; exit 2 ;;
esac
BUILD=0
[[ "${1:-}" == "--build" ]] && BUILD=1

[[ "$(uname -s)" == "Darwin" ]] || { echo "relay-memory: macOS only" >&2; exit 1; }

for d in /usr/local/bin /opt/homebrew/bin; do
  if [[ -d "$d" && ":$PATH:" != *":$d:"* ]]; then PATH="$d:$PATH"; fi
done
export PATH

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROFILE="things-relay"
CONTAINER="things-relay-relay-1"
COLIMA="$(command -v colima || true)"
DOCKER="$(command -v docker || true)"
[[ -n "$COLIMA" && -n "$DOCKER" ]] || { echo "relay-memory: colima and docker are needed; run install-relay.sh first" >&2; exit 1; }
"$COLIMA" status "$PROFILE" >/dev/null 2>&1 || { echo "relay-memory: the $PROFILE VM is not running" >&2; exit 1; }
DOCKER_HOST="$("$COLIMA" status "$PROFILE" --json | sed -n 's/.*"docker_socket": *"\([^"]*\)".*/\1/p')"
export DOCKER_HOST

line() { printf '%-28s %s\n' "$1" "$2"; }
mib() { echo $(( ${1:-0} / 1048576 )); }

# One shell in the VM prints total, available, and the kernel's OOM count.
vm() { "$COLIMA" ssh -p "$PROFILE" -- sh -c "$1" 2>/dev/null; }
read -r total avail oom <<<"$(vm 'awk "/^MemTotal:/{t=\$2} /^MemAvailable:/{a=\$2} END{printf \"%d %d \", t/1024, a/1024}" /proc/meminfo; awk "/^oom_kill /{print \$2}" /proc/vmstat')"
if [[ -n "${total:-}" ]]; then
  line "VM memory in use" "$(( total - avail )) of $total (kernel, Docker and the relay)"
  line "VM OOM kills since boot" "${oom:-unknown}"
else
  line "VM memory" "could not read; try: colima ssh -p $PROFILE -- free -m"
fi

# The container's own cgroup: current use, peak since start, limit, OOM kills.
cg="$("$DOCKER" exec "$CONTAINER" cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak \
  /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.events 2>/dev/null || true)"
if [[ -n "$cg" ]]; then
  cur="$(sed -n 1p <<<"$cg")"; peak="$(sed -n 2p <<<"$cg")"; max="$(sed -n 3p <<<"$cg")"
  kills="$(awk '$1=="oom_kill"{print $2}' <<<"$cg")"
  [[ "$max" == "max" ]] && limit="none" || limit="$(mib "$max")"
  [[ "$peak" =~ ^[0-9]+$ ]] && peak="$(mib "$peak")" || peak="not reported by this kernel"
  line "relay container now" "$(mib "$cur") (limit $limit)"
  line "relay container peak" "$peak since $("$DOCKER" inspect -f '{{.State.StartedAt}}' "$CONTAINER" | cut -c1-19)"
  line "relay container OOM kills" "${kills:-0}"
else
  line "relay container" "not running, or its memory could not be read"
fi

if [[ "$BUILD" == "1" ]]; then
  if "$DOCKER" compose version >/dev/null 2>&1; then COMPOSE=("$DOCKER" compose); else COMPOSE=(docker-compose); fi
  echo "Rebuilding the relay image without its cache, and watching the VM's memory..."
  low="$avail"
  "${COMPOSE[@]}" -f "$HERE/compose.yaml" build --no-cache --progress=quiet relay >/dev/null 2>&1 &
  build_pid=$!
  while kill -0 "$build_pid" 2>/dev/null; do
    a="$(vm 'awk "/^MemAvailable:/{printf \"%d\", \$2/1024}" /proc/meminfo')"
    [[ "$a" =~ ^[0-9]+$ ]] && (( a < low )) && low="$a"
    sleep 1
  done
  wait "$build_pid"; status=$?
  if [[ "$status" == "0" ]]; then
    line "VM peak during build" "$(( total - low )) of $total (standing was $(( total - avail )))"
  else
    line "VM peak during build" "build failed (exit $status); last low point $(( total - low )) of $total"
  fi
  read -r oom2 <<<"$(vm 'awk "/^oom_kill /{print \$2}" /proc/vmstat')"
  [[ "${oom2:-}" != "${oom:-}" ]] && line "VM OOM kills during build" "$(( ${oom2:-0} - ${oom:-0} ))"
fi
