#!/usr/bin/env bash
# Run only from the independent maintenance oneshot.
set -euo pipefail
unit=nookframe.service
home=${1:?}; shift
port=${NOOKFRAME_RESTART_PORT:-3000}
host=${NOOKFRAME_RESTART_HOST:-localhost}
allow_unconfirmed=false
npm_bin=
case ${1:-} in
  '') ;;
  --allow-unconfirmed) allow_unconfirmed=true ;;
  --update) npm_bin=${2:?}; revision=${3:?} ;;
  *) echo 'Invalid maintenance option' >&2; exit 2 ;;
esac
[[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 && ( $host == localhost || $host == 127.0.0.1 ) ]] || {
  echo 'Set NOOKFRAME_RESTART_PORT and NOOKFRAME_RESTART_HOST to a valid loopback port and host' >&2; exit 2;
}
runtime=${XDG_RUNTIME_DIR:?}/nookframe-restart
exec 9>>"$home/.maintenance.lock"
flock -n 9 || { echo 'Another Nookframe maintenance job is already running' >&2; exit 1; }
mkdir -m 700 -p -- "$runtime"
pid() { systemctl --user show "$unit" -p MainPID --value; }
old=$(pid)
previous=$(readlink -e "$home/current") || { echo 'Installed current release is missing' >&2; exit 1; }
[[ -L $home/current && $previous == "$home/releases/"* && $old =~ ^[1-9][0-9]*$ && $(readlink -e "/proc/$old/cwd") == "$previous" ]] || {
  echo "$unit must be running from the installed current release; see docs/native-restart.md" >&2; exit 1;
}
node_bin=$(readlink -e "/proc/$old/exe")
export PATH="$(dirname "$node_bin"):$PATH"
host_header=$host
if [[ $port != 80 ]]; then host_header+=":$port"; fi
probe() { curl --noproxy '*' -fsS --max-time 2 -H "Host: $host_header" "http://127.0.0.1:$port/healthz/restart"; }
switch_to() {
  local swap
  swap=$(mktemp -d -- "$home/.switch.XXXXXXXX") || return
  if ln -s -- "$1" "$swap/current" && mv -Tf -- "$swap/current" "$home/current"; then
    rmdir -- "$swap"
  else
    rm -rf -- "$swap"
    return 1
  fi
}
marker= new_marker= rollback=false
cleanup() {
  local status=$?
  if $rollback; then
    echo 'Update failed; restoring previous release' >&2
    if ! systemctl --user stop "$unit" || ! switch_to "$previous" || ! systemctl --user start "$unit"; then
      echo 'Rollback failed; inspect the service and current symlink from a host terminal.' >&2
    fi
  fi
  if [[ -n $marker ]]; then rm -f -- "$marker"; fi
  if [[ -n $new_marker ]]; then rm -f -- "$new_marker"; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
if [[ -n $npm_bin ]]; then
  echo 'Building a new release while the installed service continues running'
  candidate=$(bash scripts/stage-native-release.sh "$PWD" "$home/releases" "$npm_bin" "$revision")
  [[ -d $candidate && $candidate == "$home/releases/"* ]] || { echo 'Invalid staged release' >&2; exit 1; }
fi
[[ $(pid) == "$old" ]] || { echo 'Service changed before drain' >&2; exit 1; }
marker="$runtime/$old"
touch -- "$marker"
can_restart() {
  local status
  status=$(probe) || return 1
  case "$status" in
    "$old:idle") return 0 ;;
    "$old:unconfirmed")
      if $allow_unconfirmed; then return 0; fi
      echo 'Restart blocked: an unavailable chat agent has not confirmed exit.' >&2
      exit 1 ;;
    *) return 1 ;;
  esac
}
echo 'Waiting for active chat operations to finish'
deadline=$((SECONDS + 600))
until can_restart; do
  [[ $(pid) == "$old" && $SECONDS -lt $deadline ]] || { echo 'Drain failed; installed release unchanged.' >&2; exit 1; }
  sleep 1
done
[[ $(pid) == "$old" ]] || { echo 'Service changed during drain' >&2; exit 1; }
if [[ -n $npm_bin ]]; then
  rollback=true
  systemctl --user stop "$unit"
  switch_to "$candidate"
  systemctl --user start "$unit"
else
  systemctl --user restart "$unit"
fi
new=$(pid)
[[ $new =~ ^[1-9][0-9]*$ && $new != "$old" ]] || { echo 'Replacement PID unavailable' >&2; exit 1; }
new_marker="$runtime/$new"
touch -- "$new_marker"
deadline=$((SECONDS + 60))
until [[ $(probe) == "$new:idle" ]]; do
  [[ $(pid) == "$new" && $SECONDS -lt $deadline ]] || { echo 'Restart readiness failed' >&2; exit 1; }
  sleep 1
done
rollback=false
echo 'Replacement server is listening and ready'
if [[ -n $npm_bin ]]; then
  python3 -I scripts/retain-native-releases.py "$home" --after-update "$previous" ||
    echo 'Release cleanup incomplete; the healthy update remains active.' >&2
fi
