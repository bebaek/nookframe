#!/usr/bin/env bash
# Run only from the independent oneshot, not from the application service.
set -euo pipefail
unit=nookframe.service
port=${NOOKFRAME_RESTART_PORT:-3000}
host=${NOOKFRAME_RESTART_HOST:-localhost}
allow_unconfirmed=false
npm_bin=
if [[ $# == 1 && $1 == --allow-unconfirmed ]]; then
  allow_unconfirmed=true
elif [[ $# == 2 && $1 == --update && $2 == /* && -x $2 ]]; then
  npm_bin=$2
elif (( $# != 0 )); then
  echo 'Invalid restart option or npm executable' >&2; exit 2
fi
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 && ( $host == localhost || $host == 127.0.0.1 ) ]] || {
  echo 'Set NOOKFRAME_RESTART_PORT and NOOKFRAME_RESTART_HOST to a valid loopback port and host' >&2; exit 2;
}
[[ ${RUNTIME_DIRECTORY:?} == "${XDG_RUNTIME_DIR:?}/nookframe-restart" ]]
# Share a lock across the normal and explicit-override units. Keep the inode
# outside RuntimeDirectory so systemd cleanup cannot race a second invocation.
exec 9>"$XDG_RUNTIME_DIR/nookframe-restart.lock"
flock -n 9 || { echo 'Another Nookframe restart is already running' >&2; exit 1; }
pid() { systemctl --user show "$unit" -p MainPID --value; }
old=$(pid)
[[ $old =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$old/cwd") == "$PWD" ]] || {
  echo "$unit must be running from this checkout" >&2; exit 1;
}
# Match the running service's Node version, including nvm installations.
node_bin=$(readlink -e "/proc/$old/exe")
export PATH="$(dirname "$node_bin"):$PATH"
if [[ -n $npm_bin ]]; then
  "$npm_bin" --version >/dev/null
  for tool in python3 make c++; do
    command -v "$tool" >/dev/null || { echo "Missing build prerequisite: $tool" >&2; exit 1; }
  done
elif ! "$node_bin" scripts/native-dependencies.mjs check; then
  echo 'Native dependencies are out of date or unrecorded. Run make update-native from a host terminal, or make queue-update-native from Nookframe.' >&2
  exit 1
fi
host_header=$host
if [[ $port != 80 ]]; then host_header+=":$port"; fi
probe() { curl --noproxy '*' -fsS --max-time 2 -H "Host: $host_header" "http://127.0.0.1:$port/healthz/restart"; }
touch "$RUNTIME_DIRECTORY/$old"
can_restart() {
  local status
  status=$(probe) || return 1
  case "$status" in
    "$old:idle") return 0 ;;
    "$old:unconfirmed")
      if $allow_unconfirmed; then return 0; fi
      echo 'Restart blocked: an unavailable chat agent has not confirmed exit.' >&2
      echo 'Check the thread ID in nookctl sessions (restartBlocker: unconfirmed). Use make restart-unconfirmed (host) or make queue-restart-unconfirmed (Nookframe) only if interruption is acceptable.' >&2
      exit 1 ;;
    *) return 1 ;;
  esac
}
echo 'Waiting for active chat operations to finish before building'
until can_restart; do
  [[ $(pid) == "$old" && $SECONDS -lt 600 ]] || { echo 'Drain timed out; check nookctl sessions and the restart probe. Not restarting.' >&2; exit 1; }
  sleep 1
done
if $allow_unconfirmed; then echo 'Explicit override enabled for agents with unconfirmed exit'; fi
if [[ -n $npm_bin ]]; then
  [[ $(pid) == "$old" ]] && can_restart || { echo 'Drain changed before update; not stopping' >&2; exit 1; }
  systemctl --user stop "$unit"
  trap 'echo "Update did not complete; see docs/native-restart.md for recovery." >&2' EXIT
  echo 'Refreshing native dependencies while Nookframe is stopped'
  "$npm_bin" ci --include=dev --ignore-scripts
  "$npm_bin" rebuild node-pty --foreground-scripts
  "$node_bin" scripts/native-dependencies.mjs record
  "$node_bin" --run build
  systemctl --user start "$unit"
else
  echo 'Building with the running service’s Node runtime'
  "$node_bin" --run build
  [[ $(pid) == "$old" ]] && can_restart || { echo 'Drain changed during build; not restarting' >&2; exit 1; }
  systemctl --user restart "$unit"
fi
new=$(pid)
[[ $new =~ ^[1-9][0-9]*$ && $new != "$old" ]]
touch "$RUNTIME_DIRECTORY/$new"
deadline=$((SECONDS + 60))
until [[ $(probe) == "$new:idle" ]]; do
  [[ $(pid) == "$new" && $SECONDS -lt $deadline ]] || { echo 'Restart readiness failed' >&2; exit 1; }
  sleep 1
done
trap - EXIT
echo 'Replacement server is listening and ready'
