#!/usr/bin/env bash
# Queue maintenance outside the app's service cgroup.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
case "${1:-}" in
  --wait)
    if [[ -n ${NOOKFRAME_TMUX_SOCKET:-} ]]; then
      echo 'From Nookframe use make queue-update-native; waiting here would keep the chat busy.' >&2
      exit 1
    fi ;;
  --no-block) ;;
  *) echo 'Expected --wait or --no-block' >&2; exit 2 ;;
esac
npm_bin=$(type -P npm) && [[ $npm_bin == /* && -x $npm_bin ]] || {
  echo 'Select a Node.js 24+ installation with npm on your PATH first.' >&2; exit 1;
}
systemd-run --user "$1" --unit=nookframe-update.service --working-directory="$(pwd -P)" \
  --property=Type=oneshot --property=RuntimeDirectory=nookframe-restart --property=RuntimeDirectoryMode=0700 \
  --property=TimeoutStartSec=30min --setenv="NOOKFRAME_RESTART_PORT=${NOOKFRAME_RESTART_PORT:-3000}" \
  --setenv="NOOKFRAME_RESTART_HOST=${NOOKFRAME_RESTART_HOST:-localhost}" \
  /bin/bash scripts/restart-native.sh --update "$npm_bin"
if [[ $1 == --no-block ]]; then
  echo 'Native update queued. Follow from a host terminal: journalctl --user -u nookframe-update.service -f'
fi
