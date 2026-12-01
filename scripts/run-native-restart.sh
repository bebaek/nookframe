#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
mode=${1:?}
override=${2:-}
case "$mode" in
  --wait)
    if [[ -n ${NOOKFRAME_TMUX_SOCKET:-} ]]; then
      target=queue-restart
      if [[ -n $override ]]; then target+=-unconfirmed; fi
      echo "From Nookframe use make $target; waiting here would keep the chat busy." >&2
      exit 1
    fi ;;
  --no-block) ;;
  *) echo 'Expected --wait or --no-block' >&2; exit 2 ;;
esac

if [[ $override == --allow-unconfirmed ]]; then
  systemd-run --user "$mode" --unit=nookframe-restart-unconfirmed.service --working-directory="$(pwd -P)" \
    --property=Type=oneshot --property=RuntimeDirectory=nookframe-restart --property=RuntimeDirectoryMode=0700 \
    --property=TimeoutStartSec=20min --setenv="NOOKFRAME_RESTART_PORT=${NOOKFRAME_RESTART_PORT:-3000}" \
    --setenv="NOOKFRAME_RESTART_HOST=${NOOKFRAME_RESTART_HOST:-localhost}" \
    /bin/bash scripts/restart-native.sh --allow-unconfirmed
else
  unit=nookframe-restart.service
  state=$(systemctl --user show "$unit" -p LoadState --value)
  if [[ $state == not-found ]]; then
    echo 'Missing restart helper. From a host terminal run: make install-restart-helper' >&2
    exit 1
  fi
  [[ $state == loaded ]] || { echo "Restart helper not loaded: $state" >&2; exit 1; }
  dir=$(systemctl --user show "$unit" -p WorkingDirectory --value)
  [[ -n $dir && $(realpath -- "$dir") == "$(pwd -P)" ]] || {
    echo 'Restart helper does not target this checkout' >&2; exit 1;
  }
  # The oneshot start job completes only after the readiness check.
  args=()
  if [[ $mode == --no-block ]]; then args+=(--no-block); fi
  systemctl --user start "${args[@]}" "$unit"
fi
if [[ $mode == --no-block ]]; then echo 'Restart queued.'; fi
