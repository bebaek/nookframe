#!/usr/bin/env bash
# Run only from the independent oneshot, not from the application service.
set -euo pipefail
unit=nookframe.service
port=${NOOKFRAME_RESTART_PORT:-3000}
allow_unconfirmed=false
case "$*" in
  '') ;;
  --allow-unconfirmed) allow_unconfirmed=true ;;
  *) echo 'Invalid restart option' >&2; exit 2 ;;
esac
[[ $port =~ ^[0-9]+$ && ${RUNTIME_DIRECTORY:?} == "${XDG_RUNTIME_DIR:?}/nookframe-restart" ]]
# Share a lock across the normal and explicit-override units. Keep the inode
# outside RuntimeDirectory so systemd cleanup cannot race a second invocation.
exec 9>"$XDG_RUNTIME_DIR/nookframe-restart.lock"
flock -n 9 || { echo 'Another Nookframe restart is already running' >&2; exit 1; }
pid() { systemctl --user show "$unit" -p MainPID --value; }
old=$(pid)
[[ $old =~ ^[1-9][0-9]*$ && $(readlink -f "/proc/$old/cwd") == "$PWD" ]]
# Match the running service's Node version, including nvm installations.
node_bin=$(readlink -e "/proc/$old/exe")
export PATH="$(dirname "$node_bin"):$PATH"
probe() { curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$port/healthz/restart"; }
touch "$RUNTIME_DIRECTORY/$old"
can_restart() {
  local status
  status=$(probe) || return 1
  case "$status" in
    "$old:idle") return 0 ;;
    "$old:unconfirmed")
      if $allow_unconfirmed; then return 0; fi
      echo 'Restart blocked: an unavailable chat agent has not confirmed exit.' >&2
      echo 'Check the thread ID in nookctl sessions (restartBlocker: unconfirmed). Use make restart-unconfirmed only if interruption is acceptable.' >&2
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
echo 'Building with the running service’s Node runtime'
"$node_bin" --run build
[[ $(pid) == "$old" ]] && can_restart || { echo 'Drain changed during build; not restarting' >&2; exit 1; }
systemctl --user restart "$unit"
new=$(pid)
[[ $new =~ ^[1-9][0-9]*$ && $new != "$old" ]]
touch "$RUNTIME_DIRECTORY/$new"
deadline=$((SECONDS + 60))
until [[ $(probe) == "$new:idle" ]]; do
  [[ $(pid) == "$new" && $SECONDS -lt $deadline ]] || { echo 'Restart readiness failed' >&2; exit 1; }
  sleep 1
done
echo 'Replacement server is listening and ready'
