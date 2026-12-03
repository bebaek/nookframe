#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mode=${1:?}
operation=${2:?}
case "$operation" in
  restart|restart-unconfirmed|update-native) ;;
  *) exit 2 ;;
esac
case "$mode" in
  --wait)
    if [[ -n ${NOOKFRAME_TMUX_SOCKET:-} ]]; then
      echo "From Nookframe use make queue-$operation and finish the turn." >&2
      exit 1
    fi ;;
  --no-block) ;;
  *) exit 2 ;;
esac
home=$(systemctl --user show nookframe.service -p WorkingDirectory --value)
[[ $home == /* && -L $home/current && -f $home/start ]] || {
  echo 'No installed native release. See docs/native-restart.md.' >&2; exit 1;
}
home=$(realpath -- "$home")
# Updates use the caller's committed source; restarts use installed tooling only.
worker=$home/current/scripts/restart-native.sh
args=()
case "$operation" in
  update-native)
    npm_bin=$(type -P npm) && [[ $npm_bin == /* && -x $npm_bin ]] || {
      echo 'Select a Node.js 24+ installation with npm on your PATH first.' >&2; exit 1;
    }
    worker=$PWD/scripts/restart-native.sh
    revision=$(git rev-parse --verify HEAD)
    args=(--update "$npm_bin" "$revision")
    unit=nookframe-release-update.service ;;
  restart-unconfirmed)
    args=(--allow-unconfirmed)
    unit=nookframe-release-restart-unconfirmed.service ;;
  restart) unit=nookframe-release-restart.service ;;
esac
systemd-run --user "$mode" --collect --unit="$unit" --working-directory="$(pwd -P)" \
  --property=Type=oneshot --property=TimeoutStartSec=30min \
  --setenv="NOOKFRAME_RESTART_PORT=${NOOKFRAME_RESTART_PORT:-3000}" \
  --setenv="NOOKFRAME_RESTART_HOST=${NOOKFRAME_RESTART_HOST:-localhost}" \
  /bin/bash "$worker" "$home" "${args[@]}"
if [[ $mode == --no-block ]]; then
  echo "$operation queued. Follow from a host terminal: journalctl --user -u $unit -f"
fi
